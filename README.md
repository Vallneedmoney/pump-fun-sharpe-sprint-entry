# Pump.fun Sharpe Sprint — Steady Scalper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Vallneedmoney/pump-fun-sharpe-sprint-entry/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Vallneedmoney/pump-fun-sharpe-sprint-entry/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun.

## Strategy: Sharpe first, not PnL

The ranking is hourly Sharpe ratio over a 6-hour replay, so this bot optimises for
many small, repeatable wins and almost no losing hours — not for one moonshot.

- **Small and spread out:** 0.06 SOL per position, at most 5 open, spread over as
  many distinct mints as possible (the bar needs 20 round trips; this bot aims
  far above it).
- **Enter early on a fresh coin:** as soon as it has ≥2 SOL of real depth and
  ≥3 recent buys. Waiting for a confirmed +5% rise and momentum was tested on
  the dev window and loses — by then the launch pump is over and the coin
  mean-reverts. The launch burst itself is the edge.
- **Exit with room to run:** +20% take-profit, −3% stop-loss, trailing exit once
  a position peaks +4% (a −2% pullback from the peak locks the gain), a
  ~10-minute time exit, and a stale exit when a coin stops trading.
- **Drawdown governor:** halt new entries past 12% drawdown, flatten everything
  past 25% (the hard cap is 50%).
- **Deterministic and defensive:** every decision is a pure function of the
  events seen (no clock, no randomness); all price comparisons are exact BigInt
  cross-multiplications; malformed events are skipped, never fatal.

## Run

Node 22, standard library only, no dependencies:

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via `vendor/makefun-bot.ts`
(the kit's official shim, copied unchanged).
