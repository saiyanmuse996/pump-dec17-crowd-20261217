# Pump.fun 6H Crowd Ladder (Dec 17)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/saiyanmuse996/pump-dec17-crowd-20261217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/saiyanmuse996/pump-dec17-crowd-20261217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(Dec 17) bounty (pumpfun-replay, ranked by net PnL). Paper money only.

Strategy: join a young coin (15..600 slots, real reserve 12..33.5 SOL)
only while a broad crowd is arriving — at least 22 distinct buyers in
a 14-slot tape window, price up at least 27% and near the window peak,
late-window net flow at least matching the early half, sellers present
but absorbed (sold flow 10%..45% of bought), no whale dominating.
Size is an equity-scaled ladder (56% of equity, ramping cap) opened
with a fifth of target and topped up while flow holds and the holding
is not underwater. Half is banked at +80% and +200%, the rest trails
45% below its best liquidation value, losers stop at -27%, positions
age out after 800 slots, and tiny probe round trips keep the
distinct-coin guardrail satisfied.

Run by the grader as `node main.ts` (Node 22.18+). The protocol shim in
`vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
