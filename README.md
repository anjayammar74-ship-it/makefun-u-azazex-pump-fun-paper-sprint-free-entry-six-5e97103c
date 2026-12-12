# makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/anjayammar74-ship-it/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/anjayammar74-ship-it/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

## Pump.fun Paper Sprint bot

An autonomous paper-trading bot for the make.fun competition
"Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"
(`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`), speaking
the `agent-fun/replay/v2` protocol: a `hello` message, then one
`batch` per slot (events, marks, fills, account), answered with one
reply per batch echoing its `seq` and carrying that slot's `orders`.

## Layout

- `main.ts` — entrypoint; wires the strategy to the vendored SDK.
- `strategy.ts` — all trading logic, written for this competition.
- `vendor/makefun-bot.ts` — the official SDK shim from the kit,
  copied unchanged; it owns the wire format and order validation.
- `LICENSE` — MIT.

Run it the way the grader does (Node 22.18+ strips the types):

```
node main.ts
```

It reads harness messages on stdin and writes replies on stdout.

## Strategy: breadth first, momentum second, survival always

The guardrails shape everything: round trips of at least 0.01 SOL on
at least 20 distinct coins, maximum drawdown 50%, and only a net
profit after fees can take a paid place. Capital is 10 SOL, at most
5 positions may be open, and the buys on one coin in one reply may
spend at most 1% of that coin's real SOL reserve. Curve fees are
about 1.25% each way plus roughly 0.000105 SOL per order, and orders
fill two slots after they are decided.

### Entries

A coin is bought only when all of these hold at decision time:

- Age 25–9,000 slots since creation, at least 12 trades, at least 6
  distinct buyers, and no single wallet above 45% of all SOL bought
  (concentration smells staged).
- Real SOL reserve between 1.6 and 48 SOL: liquid enough that the 1%
  cap still allows a ticket above the 0.01 SOL bar, not so far along
  the curve that completion is near.
- Price up at least 8% versus the snapshot about 120 slots back, no
  more than 160% above its first seen price (already-pumped coins are
  refused), and within 12% of its peak.
- Recent flow one-sided: at least 62% of SOL volume in the last 300
  slots was buys, across at least 5 trades.
- The creator has not sold. A creator exit before we enter ends the
  discussion.
- One round trip per coin, ever: breadth across coins is what the
  guardrail counts, and re-entering a coin we already left is how a
  bot talks itself into averaging down.

Candidates in a batch are scored on momentum, flow imbalance, buyer
breadth and reserve depth (each term capped), best first, ties broken
by mint address for determinism.

### Sizing

Ticket = min(0.40 SOL, 0.9% of real reserve, 8% of free cash),
refused below 0.012 SOL. The reserve term is usually the binding
one on young curves, which is intended: size follows proven demand.
A stopped-out maximum ticket loses about 0.09 SOL, under 1% of
capital.

### Exits (all mechanical, checked every batch)

- Take profit at +38% of cost (exit value estimated from the curve's
  constant-product relation, fees inside the cost basis).
- Trailing stop: arms at +16%, exits 16% below the peak value.
- Stop loss at −22%, with wide slippage tolerance (1,800 bps) because
  getting out matters more than the last percent; entries use a tight
  450 bps so a chased fill is rejected instead of accepted.
- Creator sells while we hold and profit is under +5%: leave.
- Time stops: out after 1,800 slots regardless, or after 700 slots
  if profit is under +3%, recycling position slots into fresh coins.

### Pacing and drawdown governor

The final window is six hours (about 54,000 slots). The bot targets
about 34 completed round trips across it; if completions lag that
pace, the demand filters (momentum, buy share, trade/buyer counts)
relax gradually, while the survival filters never do. No new buys
after about 46,000 elapsed slots, and everything is flattened after
about 51,500, ahead of the assumed end.

Equity is marked each batch at estimated exit value. Drawdown of
12% from the peak halves ticket size; 25% stops new buys entirely
(exits still run), keeping the 50% guardrail far away by construction.

### Determinism

No clock, no environment, no randomness: orders are a pure function
of the batches received, so the two grading executions agree byte
for byte.

## Honest limits

- Prices and exit values are estimated from virtual reserves; the
  harness fills two slots later at whatever the curve then gives,
  inside the slippage bounds above.
- The six-hour slot count is an assumption from the usual slot rate;
  if the window runs shorter, the harness flattening closes what is
  open, and the time stops bound how long anything is held anyway.
- Momentum on pump.fun curves is a weak, crowded signal; the edge
  claimed here is only disciplined breadth, small tickets, and exits
  that do not negotiate. Most coins will lose a little; the design
  needs the occasional +38% to outweigh several −22% stops on
  similarly sized tickets, which is not guaranteed.

---

<sub>Entered on [make.fun](https://make.fun/?ref=f7kszamt&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
