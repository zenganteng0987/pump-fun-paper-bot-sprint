// Pump.fun 6H paper bot v2: fewer, smaller dip trades with quicker exits.
// Protocol agent-fun/replay/v2. Decisions use only the hello/batch stream:
// slot numbers, curve reserves and trade flow, in a fixed order. No clock,
// no environment, no randomness, so both grader executions agree.
//
// Why this shape: curve plus transaction fees ate the v1 edge. Trading
// 0.04 SOL across 29 coins paid about 0.035 SOL in fees for a small gross
// gain. This version stakes 0.02 SOL, caps entries near the 20-coin
// guardrail, takes profit sooner, stops out tighter and leaves stale
// positions earlier, so fee drag per round trip falls sharply.
//
// Entry idea stays dip-buying established coins: real reserve at least
// about 10 SOL, 100+ trades, price at most 74% of its recent window high,
// window momentum down but not collapsed, and recent buy flow returning
// while price stops falling. One buy per coin, at most 5 open positions.
// A pace fallback relaxes the bar late if too few coins are round-tripped.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const CFG = {
  stakeCap: 20_000_000n, // 0.02 SOL ceiling per buy
  stakeFloor: 20_000_000n, // never below 0.02 SOL; guardrail round trip is 0.01
  reserveMin: 10.0, // SOL of real reserve before a coin counts as established
  reserveMax: 70.0,
  ageMin: 300, // slots since first seen
  ageMax: 9_000,
  tradesMin: 100,
  window: 300, // slots of flow examined for the dip
  windowBuySolMin: 0.5,
  windowBuysMin: 7,
  windowBuyersMin: 6,
  sellShareMax: 2.5, // sells may dominate the dip window
  singleBuyerMax: 0.6,
  momentumMin: 0.4, // price versus about one window ago
  momentumMax: 0.92,
  birthMultipleMax: 30.0, // price versus first seen price
  birthMultipleMin: 1.5,
  recent: 40, // slots of confirmation flow
  recentBuySolMin: 0.35,
  recentSellShareMax: 0.8,
  recentMomentumMin: 1.0,
  recentMomentumMax: 1.3,
  dipShareOfHigh: 0.74, // price at most 74% of window high
  takeProfit: 1.1, // estimated sell value over cost
  trailArm: 1.06,
  trailDrop: 0.95,
  stopLoss: 0.92,
  holdMax: 400, // slots
  lockAfter: 300,
  lockRatio: 1.03,
  staleAfter: 250, // slots without a trade on a held coin before leaving it
  buySlippageBps: 300,
  sellSlippageBps: 1_000,
  buysPerBatch: 1,
  entriesMax: 24,
  entryCooldown: 60,
  historyKeep: 700, // slots of per-coin history retained
};

type FlowMark = { slot: number; buy: boolean; sol: number; user: string };
type PriceMark = { slot: number; price: number };
type CoinState = {
  firstSlot: number;
  firstPrice: number;
  flow: FlowMark[];
  prices: PriceMark[];
  lastTradeSlot: number;
};
type PositionState = { entrySlot: number; peakRatio: number; buyLamports: bigint };

const coins = new Map<string, CoinState>();
const everBought = new Set<string>();
const positions = new Map<string, PositionState>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let lastEntrySlot = -1_000_000;

function spotPrice(quote: bigint, token: bigint): number {
  return token === 0n ? 0 : Number(quote) / Number(token);
}

function estimatedSell(tokens: bigint, quote: bigint, token: bigint): number {
  if (tokens === 0n || token === 0n) return 0;
  const t = Number(tokens);
  return Number(quote) * (t / (Number(token) + t)) * 0.987;
}

function newCoin(slot: number, quote: bigint, token: bigint): CoinState {
  return {
    firstSlot: slot,
    firstPrice: spotPrice(quote, token),
    flow: [],
    prices: [],
    lastTradeSlot: slot,
  };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        everBought.add(fill.mint);
        positions.set(fill.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          buyLamports: BigInt(fill.quote_lamports),
        });
      } else {
        const held = positions.get(fill.mint);
        if (held !== undefined && held.buyLamports >= LAMPORTS_PER_SOL / 100n) {
          roundTripped.add(fill.mint);
        }
        positions.delete(fill.mint);
      }
    }

    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!coins.has(event.mint)) {
          coins.set(
            event.mint,
            newCoin(
              event.slot,
              BigInt(event.virtual_quote_reserves),
              BigInt(event.virtual_token_reserves),
            ),
          );
        }
      } else if (event.event === 'TradeEvent') {
        let coin = coins.get(event.mint);
        if (coin === undefined) {
          coin = newCoin(
            event.slot,
            BigInt(event.virtual_quote_reserves),
            BigInt(event.virtual_token_reserves),
          );
          coins.set(event.mint, coin);
        }
        coin.flow.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(BigInt(event.quote_amount)) / 1e9,
          user: event.user,
        });
        coin.lastTradeSlot = event.slot;
        touched.add(event.mint);
      }
    }
    for (const mint of touched) {
      const coin = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        coin.prices.push({
          slot: batch.slot,
          price: spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        });
      }
      const cutoff = batch.slot - CFG.historyKeep;
      while (coin.flow.length > 0 && coin.flow[0].slot < cutoff) coin.flow.shift();
      while (coin.prices.length > 0 && coin.prices[0].slot < cutoff) coin.prices.shift();
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
      else pendingBuy.add(pending.order.mint);
    }

    // Exits first, so a freed slot is visible before entries are considered.
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      const held = positions.get(mint);
      if (curve === undefined || curve.complete || held === undefined) continue;
      if (pos.cost_lamports === 0n) continue;
      const ratio =
        estimatedSell(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) /
        Number(pos.cost_lamports);
      if (ratio > held.peakRatio) held.peakRatio = ratio;
      const heldSlots = batch.slot - held.entrySlot;
      const coin = coins.get(mint);
      const stale = coin !== undefined && batch.slot - coin.lastTradeSlot > CFG.staleAfter;
      const shouldExit =
        ratio >= CFG.takeProfit ||
        ratio <= CFG.stopLoss ||
        (held.peakRatio >= CFG.trailArm && ratio <= held.peakRatio * CFG.trailDrop) ||
        heldSlots >= CFG.holdMax ||
        (heldSlots >= CFG.lockAfter && ratio >= CFG.lockRatio) ||
        (stale && heldSlots >= 150);
      if (shouldExit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: CFG.sellSlippageBps,
        });
        pendingSell.add(mint);
      }
    }

    // Pace fallback: relax entry bars late if the guardrail count is short.
    const counted = new Set<string>([...roundTripped, ...state.positions.keys(), ...pendingBuy]);
    const elapsed = batch.slot - firstSlot;
    let relax = 1;
    if (elapsed > 30_000 && counted.size < 22) relax = 0.45;
    else if (elapsed > 18_000 && counted.size < 15) relax = 0.65;
    else if (elapsed > 8_000 && counted.size < 6) relax = 0.8;

    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    for (const order of orders) freeCash -= txFee;

    type Candidate = { mint: string; score: number; amount: bigint };
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (everBought.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = batch.slot - coin.firstSlot;
      if (age < CFG.ageMin || age > CFG.ageMax) continue;
      if (curve.trades < CFG.tradesMin * relax) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < CFG.reserveMin * relax || realSol > CFG.reserveMax) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < CFG.stakeFloor) continue;

      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (coin.firstPrice > 0) {
        const birthMultiple = price / coin.firstPrice;
        if (birthMultiple > CFG.birthMultipleMax || birthMultiple < CFG.birthMultipleMin) continue;
      }
      let reference = 0;
      for (const mark of coin.prices) {
        if (mark.slot >= batch.slot - CFG.window - 40) {
          reference = mark.price;
          break;
        }
      }
      if (reference <= 0) continue;
      const momentum = price / reference;
      if (momentum < 1 + (CFG.momentumMin - 1) * relax || momentum > CFG.momentumMax) continue;

      let buySol = 0;
      let sellSol = 0;
      let buys = 0;
      const buyers = new Map<string, number>();
      for (const trade of coin.flow) {
        if (trade.slot < batch.slot - CFG.window) continue;
        if (trade.buy) {
          buySol += trade.sol;
          buys += 1;
          buyers.set(trade.user, (buyers.get(trade.user) ?? 0) + trade.sol);
        } else {
          sellSol += trade.sol;
        }
      }
      if (buySol < CFG.windowBuySolMin * relax || buys < CFG.windowBuysMin * relax) continue;
      if (buyers.size < CFG.windowBuyersMin * relax) continue;
      if (sellSol > buySol * (CFG.sellShareMax / relax)) continue;
      let topBuyer = 0;
      for (const value of buyers.values()) if (value > topBuyer) topBuyer = value;
      if (buySol > 0 && topBuyer / buySol > CFG.singleBuyerMax) continue;

      let recentBuySol = 0;
      let recentSellSol = 0;
      for (const trade of coin.flow) {
        if (trade.slot < batch.slot - CFG.recent) continue;
        if (trade.buy) recentBuySol += trade.sol;
        else recentSellSol += trade.sol;
      }
      if (recentBuySol < CFG.recentBuySolMin * relax) continue;
      if (recentSellSol > recentBuySol * (CFG.recentSellShareMax / relax)) continue;
      let recentReference = 0;
      let windowHigh = 0;
      for (const mark of coin.prices) {
        if (mark.slot >= batch.slot - CFG.window && mark.price > windowHigh) windowHigh = mark.price;
        if (recentReference === 0 && mark.slot >= batch.slot - CFG.recent - 15) {
          recentReference = mark.price;
        }
      }
      if (recentReference <= 0 || windowHigh <= 0) continue;
      const recentMomentum = price / recentReference;
      if (
        recentMomentum < 1 + (CFG.recentMomentumMin - 1) * relax ||
        recentMomentum > CFG.recentMomentumMax
      ) {
        continue;
      }
      if (price > windowHigh * CFG.dipShareOfHigh) continue;

      const amount = cap < CFG.stakeCap ? cap : CFG.stakeCap;
      const score =
        Math.log(1 + buySol) +
        Math.log(momentum) * 2 +
        Math.min(realSol, 30) / 60 -
        sellSol / (buySol + 0.001);
      candidates.push({ mint, score, amount });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let buysSent = 0;
    const entryCapped = everBought.size + pendingBuy.size >= CFG.entriesMax && counted.size >= 22;
    const coolingDown = batch.slot - lastEntrySlot < CFG.entryCooldown && counted.size >= 22;
    for (const candidate of candidates) {
      if (entryCapped || coolingDown) break;
      if (buysSent >= CFG.buysPerBatch) break;
      if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
      if (freeCash < candidate.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.amount,
        max_slippage_bps: CFG.buySlippageBps,
      });
      lastEntrySlot = batch.slot;
      freeCash -= candidate.amount + txFee;
      slotsFree -= 1;
      buysSent += 1;
    }

    return orders;
  },
});
