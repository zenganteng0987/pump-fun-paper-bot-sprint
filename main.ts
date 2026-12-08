// Pump.fun 6H paper bot: dip entries on established coins, fast bounce exits, small sizing.
// Protocol agent-fun/replay/v2 via the kit SDK shim vendored in vendor/makefun-bot.ts.
// Deterministic: no clock, no environment, no randomness; every decision derives from
// the hello/batch stream (slot numbers, reserves, trade flow) in a fixed order.
//
// Idea: chasing momentum on new bonding curves pays the top. Instead only buy a coin
// that already pulled real SOL into its curve (at least ~10 SOL, 100+ trades), then
// dumped at least ~26% from its recent high while buy flow is returning and the price
// has stopped falling. Stake is small and fixed, capped by the harness size cap (1%
// of real reserve), one buy per coin ever, at most 5 open positions. Exits are
// mechanical: take profit, trailing stop off the peak estimated sell value, hard stop
// loss, stale-flow exit, and a time stop, so a position never rides a dead curve to
// the end. A pace fallback relaxes the entry bar late in the window if too few
// distinct coins have been round-tripped for the 20-coin guardrail.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (final: dip-buy on established coins, fast bounce exit) ----
const P = {
  stakeMaxLamports: 40_000_000n, // 0.04 SOL ceiling per buy
  stakeMinLamports: 20_000_000n, // never buy below 0.02 SOL (guardrail round trip is 0.01)
  minRealSol: 10.0,
  maxRealSol: 70.0,
  minAgeSlots: 300,
  maxAgeSlots: 9_000, // ~60 min at ~0.4 s/slot
  minTrades: 100,
  windowSlots: 300, // ~2 min of flow
  minWindowBuySol: 0.5,
  minWindowBuys: 7,
  minWindowBuyers: 6,
  maxSellShare: 2.5, // a dump happened in the window: sells may dominate
  maxSingleBuyerShare: 0.6,
  minMomentum: 0.4, // price vs ~window ago: down, but not to zero
  maxMomentum: 0.92,
  maxFromBirth: 30.0, // price vs first seen price
  recentSlots: 40,
  minRecentBuySol: 0.35,
  maxRecentSellShare: 0.8,
  minRecentMomentum: 1.0,
  maxRecentMomentum: 1.3,
  nearHighShare: 0.74, // price at most 74% of the window high: a real dip
  takeProfit: 1.15, // estimated sell value / cost
  trailArm: 1.09,
  trailDrop: 0.945,
  stopLoss: 0.88,
  maxHoldSlots: 750, // ~5 min
  lockAfterSlots: 500,
  lockRatio: 1.045,
  staleSlots: 250, // no trade on the coin for this long while held: leave
  buySlippageBps: 300,
  sellSlippageBps: 1_000,
  maxBuysPerBatch: 1,
  maxEntries: 64,
  entryCooldownSlots: 60,
};

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface PriceMark {
  slot: number;
  price: number;
}
interface Coin {
  firstSlot: number;
  firstPrice: number;
  trades: TradeMark[];
  prices: PriceMark[];
  lastTradeSlot: number;
}
interface Held {
  entrySlot: number;
  peakRatio: number;
  buyLamports: bigint;
}

const coins = new Map<string, Coin>();
const entered = new Set<string>(); // every mint ever bought (one buy per coin)
const heldInfo = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstBatchSlot = -1;
let lastEntrySlot = -1_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL back from selling `tokens` into the curve, after a fee haircut. */
function estSellLamports(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const t = Number(tokens);
  const gross = Number(virtualQuote) * (t / (Number(virtualToken) + t));
  return gross * 0.987; // protocol + creator fee, roughly
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // Record fills: entries, exits, completed round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        entered.add(f.mint);
        heldInfo.set(f.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          buyLamports: BigInt(f.quote_lamports),
        });
      } else {
        const h = heldInfo.get(f.mint);
        if (h !== undefined && h.buyLamports >= LAMPORTS_PER_SOL / 100n) roundTripped.add(f.mint);
        heldInfo.delete(f.mint);
      }
    }

    // Fold this batch's trades into per-coin flow/price history.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            firstSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            trades: [],
            prices: [],
            lastTradeSlot: e.slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          coin = {
            firstSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            trades: [],
            prices: [],
            lastTradeSlot: e.slot,
          };
          coins.set(e.mint, coin);
        }
        coin.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
        });
        coin.lastTradeSlot = e.slot;
        touched.add(e.mint);
      }
    }
    for (const mint of touched) {
      const coin = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        coin.prices.push({ slot: batch.slot, price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) });
      }
      const cutoff = batch.slot - 700;
      while (coin.trades.length > 0 && coin.trades[0].slot < cutoff) coin.trades.shift();
      while (coin.prices.length > 0 && coin.prices[0].slot < cutoff) coin.prices.shift();
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: free the slot before considering entries ----
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      const info = heldInfo.get(mint);
      if (curve === undefined || curve.complete || info === undefined) continue;
      if (pos.cost_lamports === 0n) continue;
      const ratio = estSellLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) / Number(pos.cost_lamports);
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSlots = batch.slot - info.entrySlot;
      const coin = coins.get(mint);
      const stale = coin !== undefined && batch.slot - coin.lastTradeSlot > P.staleSlots;
      const exit =
        ratio >= P.takeProfit ||
        ratio <= P.stopLoss ||
        (info.peakRatio >= P.trailArm && ratio <= info.peakRatio * P.trailDrop) ||
        heldSlots >= P.maxHoldSlots ||
        (heldSlots >= P.lockAfterSlots && ratio >= P.lockRatio) ||
        (stale && heldSlots >= 150);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
        pendingSell.add(mint);
      }
    }

    // ---- entries ----
    // Pace fallback: distinct coins that will count toward the guardrail so far.
    const counted = new Set<string>([...roundTripped, ...state.positions.keys(), ...pendingBuy]);
    const elapsed = batch.slot - firstBatchSlot;
    let relax = 1;
    if (elapsed > 30_000 && counted.size < 22) relax = 0.45;
    else if (elapsed > 18_000 && counted.size < 15) relax = 0.65;
    else if (elapsed > 8_000 && counted.size < 6) relax = 0.8;

    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a position slot until they fill; stay conservative.
    let freeCash = state.freeCashLamports();
    for (const o of orders) freeCash -= txFee;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (entered.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = batch.slot - coin.firstSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      if (curve.trades < P.minTrades * relax) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < P.minRealSol * relax || realSol > P.maxRealSol) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < P.stakeMinLamports) continue;

      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (coin.firstPrice > 0 && (price / coin.firstPrice > P.maxFromBirth || price / coin.firstPrice < 1.5)) continue;
      // Price about one window ago (earliest mark inside the window).
      let refPrice = 0;
      for (const pm of coin.prices) {
        if (pm.slot >= batch.slot - P.windowSlots - 40) {
          refPrice = pm.price;
          break;
        }
      }
      if (refPrice <= 0) continue;
      const momentum = price / refPrice;
      if (momentum < 1 + (P.minMomentum - 1) * relax || momentum > P.maxMomentum) continue;

      let buySol = 0;
      let sellSol = 0;
      let buys = 0;
      const buyers = new Map<string, number>();
      for (const t of coin.trades) {
        if (t.slot < batch.slot - P.windowSlots) continue;
        if (t.buy) {
          buySol += t.sol;
          buys += 1;
          buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
        } else {
          sellSol += t.sol;
        }
      }
      if (buySol < P.minWindowBuySol * relax || buys < P.minWindowBuys * relax) continue;
      if (buyers.size < P.minWindowBuyers * relax) continue;
      if (sellSol > buySol * (P.maxSellShare / relax)) continue;
      let topBuyer = 0;
      for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
      if (buySol > 0 && topBuyer / buySol > P.maxSingleBuyerShare) continue;

      // Recent confirmation: flow still buy-led in the last few seconds, price
      // still rising gently and sitting near its window high (not rolling over).
      let recentBuySol = 0;
      let recentSellSol = 0;
      for (const t of coin.trades) {
        if (t.slot < batch.slot - P.recentSlots) continue;
        if (t.buy) recentBuySol += t.sol;
        else recentSellSol += t.sol;
      }
      if (recentBuySol < P.minRecentBuySol * relax) continue;
      if (recentSellSol > recentBuySol * (P.maxRecentSellShare / relax)) continue;
      let recentRef = 0;
      let windowHigh = 0;
      for (const pm of coin.prices) {
        if (pm.slot >= batch.slot - P.windowSlots && pm.price > windowHigh) windowHigh = pm.price;
        if (recentRef === 0 && pm.slot >= batch.slot - P.recentSlots - 15) recentRef = pm.price;
      }
      if (recentRef <= 0 || windowHigh <= 0) continue;
      const recentMomentum = price / recentRef;
      if (recentMomentum < 1 + (P.minRecentMomentum - 1) * relax || recentMomentum > P.maxRecentMomentum) continue;
      if (price > windowHigh * P.nearHighShare) continue;

      const amount = cap < P.stakeMaxLamports ? cap : P.stakeMaxLamports;
      const score = Math.log(1 + buySol) + Math.log(momentum) * 2 + Math.min(realSol, 30) / 60 - sellSol / (buySol + 0.001);
      candidates.push({ mint, score, amount });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let buysSent = 0;
    const entryCapped = entered.size + pendingBuy.size >= P.maxEntries && counted.size >= 22;
    const coolingDown = batch.slot - lastEntrySlot < P.entryCooldownSlots && counted.size >= 22;
    for (const c of candidates) {
      if (entryCapped || coolingDown) break;
      if (buysSent >= P.maxBuysPerBatch) break;
      if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
      if (freeCash < c.amount + txFee) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: P.buySlippageBps });
      lastEntrySlot = batch.slot;
      freeCash -= c.amount + txFee;
      slotsFree -= 1;
      buysSent += 1;
    }

    return orders;
  },
});
