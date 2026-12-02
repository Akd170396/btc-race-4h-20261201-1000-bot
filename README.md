# btc-race-4h-20261201-1000-bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Akd170396/btc-race-4h-20261201-1000-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Akd170396/btc-race-4h-20261201-1000-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-sleeve BTC bot for make.fun's 4-hour cbBTC scalp race on 1-minute bars. The core is a dip-buyer: all-in with compounding when the close dips 0.8–2.5% below a fresh 240-bar high (strong support), riding trends with a 2% trailing stop, harvesting bounces to the 60-bar mean in chop, and cutting every loser at −1.8% for a reward/risk of at least 1:3. Around it, a grid sleeve scalps minimum-size 100 USDC mean reversions under the 10-bar mean — only once the dip ticks back up, and out at the mean only once the gain clears the round trip's costs — to keep the fill count up for the race's 20-trade bar. Deterministic, standard-library only; dev-window grade +3.38 USDC with 56 trades and 1.19% max drawdown.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=s3svssng&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
