[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/oy-builds/two-dollars-replay-20261205/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/oy-builds/two-dollars-replay-20261205/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Two Dollars, One Replay — Early-Momentum Paper Bot

A deterministic paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve replay. It trades 10 SOL of paper money over the frozen replay window.

## Strategy

Simple and robust, no cleverness. Measured on the kit's dev window first:
a fresh curve's price is set by its first slot's trades, so buying a new
mint means buying the spike — per-slot prices after entry drift down, and
exits can only be decided at the end of a slot, after that slot's dumps.
So the bot does not chase the spike; it waits for a healthy early run.

- **Entry:** a mint becomes a candidate only once it is 200–1200 slots old,
  its price is 1.2–2.0x its creation price, and its real SOL reserve is at
  least 4 SOL (the 1% order cap then allows a 0.04 SOL buy). One small fixed
  stake (0.05 SOL, capped by the 1% reserve cap) per mint, one buy per mint.
- **Exits:** sell the whole position on the first of a fixed take-profit at
  +15% of cost, a hard stop-loss at −8% of cost, a tight trailing stop at
  97% of the position's best mark once it has been up 5%, or a maximum hold
  of 7200 slots. Curves that complete are closed by the replay itself.
- **Risk limits:** at most 5 open positions, a fixed stake so no single coin
  can sink the book, and a cooldown-free one-entry-per-mint rule.
- **Determinism:** no clock, no randomness, no network. Every decision is a
  pure function of the `hello`/`batch` stream (insertion-ordered maps fed by
  the batch stream), so two runs on the same events produce byte-identical
  action logs.

Dev-window result (kit grader, process driver): net PnL about −0.39 SOL over
167 round trips on 167 coins, max drawdown about 0.04 — the dev window is a
hard down market for longs, and this is the least-negative robust config
found; see `strategy.ts` for the parameters.

## Layout

- `main.ts` — the bot entrypoint (`node /bot/main.ts` under the grader).
- `strategy.ts` — the strategy (parameters + entry/exit rules).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` shim, copied byte-identical.

## Local grading

Run the kit's local grader from the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
