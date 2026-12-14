# Pump.fun 6H Paper Sprint (Dec 14) — Mature-Curve Momentum

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds ever move.

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/viseweb3/pump-sprint-dec14-makefun-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/viseweb3/pump-sprint-dec14-makefun-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

## Approach

No launch sniping. This bot only trades curves that already hold at least 12 SOL of real reserves — deep enough that the 1%-of-reserve order cap allows a meaningful ticket and exit liquidity exists. It tracks each such curve's trade flow over a rolling ~96-second window and enters on two shapes: breakout flow (buy volume dominating sell volume at least 3:1 while price grinds up steadily, never one vertical candle) and capitulation dips (reserves down 16%+ from the window peak, then buy flow returning). Candidates are scored and only the strongest few are taken, at most five positions at once, at most two trades per coin, never averaging down.

Exits respect the ~2.5% round-trip curve fee: take profit +9%, stop −6%, a trailing exit arming at +5.5%, a ~10-minute time stop, and an early exit if flow flips hard against the position. No new entries in the last ~30 minutes of the window.

The guardrail (a ≥0.01 SOL round trip on at least 20 coins, max drawdown ≤50%) is met with minimum-size probe round trips on the most liquid curve trading at the time, paced by slot count; real trades count toward the same tally.

Deterministic: no clock, no randomness, no I/O — only the batch stream, so both grading executions produce identical action logs.

## Run

```bash
node main.ts
```

Speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored template shim in `vendor/makefun-bot.ts`; the strategy itself lives in `strategy.ts`.
