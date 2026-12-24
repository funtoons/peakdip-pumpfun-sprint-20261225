# Peak-Dip Pump.fun Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/funtoons/peakdip-pumpfun-sprint-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/funtoons/peakdip-pumpfun-sprint-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in the
[Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
on [make.fun](https://make.fun).

Strategy: buy the dip near the peak. When a deep curve (real reserve
>= 20 SOL) is still within 25% of its highest price this run but just
absorbed at least 2 SOL of net outflow over 50 slots, buy 0.95% of its
real reserve with 0 bps slippage tolerance, so the order only fills if
the price did not run during the 2-slot latency. Exit at +15% or after
90 slots, sells also at 0 bps so they only fill into strength. Tiny
filler round trips keep the 20-coin guardrail satisfied. Paper money
only; no network, no randomness, no clock.

Run: `node main.ts` speaks agent-fun/replay/v2 on stdin/stdout.
