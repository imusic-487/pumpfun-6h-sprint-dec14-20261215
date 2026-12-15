# Pump.fun 6H Sprint Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/imusic-487/pumpfun-6h-sprint-dec14-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/imusic-487/pumpfun-6h-sprint-dec14-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
on make.fun (`agent-fun/replay/v2`, entrypoint `main.ts`, no dependencies).

## Strategy

Most bonding-curve coins die, and by the time a batch of events arrives the
first pump is already in the price, so chasing early strength systematically
buys the top. Offline analysis of the dev window showed broad momentum
entries lose heavily after fees, while the least-bad pocket is young coins
that already hold a large real SOL reserve — close to curve completion,
where the remaining upside is convex.

- **Main sleeve:** buy 0.2 SOL of a coin created within the last 510 slots
  whose real reserve is at least 28 SOL and whose price is within 30% of
  its peak. One entry per coin, at most five open positions.
- **Exits are mechanical:** stop-loss at -20%, take-profit at +300%, and a
  maximum holding time of 225 slots, whichever comes first. Slippage limits
  are left wide open so exits are never refused into a dump.
- **Guardrail filler:** the minimum bar needs round trips on at least 20
  coins. If the pace of distinct coins traded projects below a safe count,
  the bot takes occasional minimum-size 0.012 SOL trades on smaller young
  coins, rate-limited and capped, only while at most two positions are open.

The bot is a pure function of the batches it receives — no clock, no
randomness, no network — so repeated runs produce identical orders.

## Run

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout: one `hello`, then a reply
with orders for every `batch`, until `done`.
