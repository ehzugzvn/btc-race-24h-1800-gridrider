# Grid Rider — Flat-Market Scalper

A cbBTC trading bot for the make.fun bounty [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800).

![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)
[![make.fun rank](https://make.fun/badge/btc-race-24h-20261201-1800/ehzugzvn/btc-race-24h-1800-gridrider/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![make.fun reward](https://make.fun/badge/btc-race-24h-20261201-1800/ehzugzvn/btc-race-24h-1800-gridrider/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

## Strategy

Pure causal, two legs sharing one long-only position on $1,000 paper USDC:

- **Trend leg:** buy with all cash when the 60-minute return exceeds +50bp and the
  close makes a new 60-minute high. Sell half at +1.0% from entry, exit the rest
  on a 1.0% trailing stop from the peak or after 240 bars held, then cool down
  for 3 bars.
- **Grid leg:** while the 60-minute return stays inside ±25bp (flat regime),
  buy $100 on every 30bp dip from the last grid anchor and sell $100 on every
  30bp rise. The anchor moves to the close on every grid trade.

No memorised schedule, no look-ahead, no wall clock, no network — every order
is decided from bars already closed. Deterministic: the same bars always give
the same orders.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, speaks
  `agent-fun/bars-replay/v1`).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-for-byte.
- `LICENSE` — MIT.
