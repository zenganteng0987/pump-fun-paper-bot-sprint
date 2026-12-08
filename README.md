# Pump.fun Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zenganteng0987/pump-fun-paper-bot-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zenganteng0987/pump-fun-paper-bot-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL).

Strategy: dip-buy on established coins. A coin is bought once, with a small
fixed stake capped by the 1%-of-real-reserve order limit, only after it has
pulled at least ~10 SOL of real reserve and 100+ trades, dumped at least ~26%
from its recent high, and buy flow is returning while the price stops falling.
Exits are mechanical: take profit, trailing stop off the peak estimated sell
value, hard stop loss, stale-flow exit, and a time stop. A pace fallback
relaxes the entry bar late in the window so at least 20 distinct coins are
round-tripped.

Run by the grader as `node main.ts`; the kit SDK shim is vendored at
`vendor/makefun-bot.ts`. No network, no clock, no randomness.
