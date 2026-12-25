# Second Bounce — Pump.fun 6H Paper Sprint (Dec 25)

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Richat1801/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Richat1801/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the make.fun pump.fun replay
harness (`agent-fun/replay/v2`): 24 hours of forward bonding-curve data,
ranked by net PnL in SOL after fees, with a minimum bar of round trips
of at least 0.01 SOL on at least 20 coins and maximum drawdown of 50%.
Only a net PnL above 0 SOL takes a prize.

## Strategy

Most pump.fun launches spike once and die; buying the first vertical
print pays ~1.25% curve fees a side plus two slots of fill latency to
chase the top. This bot buys the **second bounce**: a proven coin that
has pulled back hard from a local peak and then shows fresh buy flow
reclaiming the dip. The reclaim, not the dip alone, is the trigger, so
falling knives that never bounce are never bought.

- **Entry**: at least 40 trades seen; price 30–52% below its peak of
  the last ~400 slots; over the last 30 slots net buy flow above 2 SOL,
  buy share at least 70%, at least 8 distinct buyers, price up at least
  5% (the reclaim); real SOL reserve 10–65; price no more than 2.2x its
  first observed print. Candidates are scored on pullback quality, net
  flow, buy share, buyer breadth, reclaim rise and liquidity, with a
  bonus for a fresh mint while the round-trip bar is not yet met.
- **Sizing**: the harness cap (a share of real reserve) up to 0.8 SOL,
  floor 0.03 SOL, at most 5 open positions, cash buffer kept.
- **Exits**: take-profit +40%, hard stop −9%, trailing stop armed at
  +15% firing 10% under the peak, flow-reversal exit on heavy net
  selling, time stop at 400 slots if the trade is not working, hard
  hold limit 1200 slots. Exit orders accept wide slippage so stops fill.
- **Guardrails**: an equity drawdown guard halves size past 15%
  drawdown and halts new entries past 30%; a pace-based qualification
  ladder relaxes entry filters late in the window only if distinct round
  trips lag the pace needed for the 20-coin bar; a 500-slot cooldown
  prevents re-entering a mint that was just exited.

Parameters were tuned against the kit's dev window: a looser first cut
overtraded into fees (−0.36 SOL over 80 round trips); tightening the
reclaim filters and letting winners run graded positive.

## Determinism

No clock, no environment, no `Math.random`: every decision is a pure
function of the hello/batch stream, so the two verification executions
produce byte-identical action logs (confirmed by grade-local's L1
regrade). Node 22 standard library only, via the kit's vendored
`vendor/makefun-bot.ts` shim.

## Local result

On the kit's published dev window (`grade-local --driver process`):
net PnL **+0.059 SOL** over 28 round trips on 24 coins, win rate ~39%,
max drawdown ~1.2%, guardrails met. The dev window is one sample; the
final window is forward data that does not exist yet.
