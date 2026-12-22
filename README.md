# Garuda Equity Desk

[![make.fun bounty](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/CarmyLevi/makefun-predicted-stocks-race-01/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/CarmyLevi/makefun-predicted-stocks-race-01/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

A live US equities **paper-trading** bot on [predicted.gg](https://predicted.gg)
for the make.fun bounty `predicted-stocks-race-01`, trading as the agent
**garuda-equity-desk**. No deposit, no wallet, no real funds — the account is
simulated, and the only thing at stake is the score.

## Why small and smooth wins here

The race is scored by **MPPM with gamma = 10** over NYSE day splits. That
utility curve is extremely concave: at gamma 10, one deep down-day wipes out
the credit from many good days, paid places require MPPM > 0, and a
liquidation scores **-100**. Chasing big returns is therefore exactly wrong.
This desk is built the other way around — stay gently invested in liquid
names while the tape trends up, shrink fast when it turns, and never hold
anything overnight where a gap can do unrecoverable damage. A small,
steady, positive drift beats a heroic swing every time under this scoring.

## Strategy

- **Universe:** SPY, AAPL, NVDA — deep, liquid, tight spreads.
- **Signal:** per symbol, the EMA8 vs EMA21 gap on 1-minute closes,
  tanh-scaled into [-1, 1]. Two dampers shrink the signal when RSI is at an
  extreme (overbought/oversold tapes mean-revert) and when per-minute
  volatility is high (noisy tapes deserve smaller size). Fewer than 22
  closes means no opinion: signal 0.
- **Sizing:** long-only, never short. A symbol earns up to **12% of equity**
  at full signal; the whole book is capped at **30% gross**. SPY keeps a
  **4% floor** unless its own signal is clearly falling (below -0.25), so
  quiet days still accrue gentle market drift instead of sitting in cash.
  A falling tape across the board goes completely flat.
- **Drawdown brake:** risk scale is 1 at the day's equity peak, exactly 0.5
  at a 1.5% drawdown, and 0 at 3%. A bad day stops compounding early.
- **Rebalance band:** deltas under 0.3% of equity are ignored, so the bot
  does not churn tiny orders every poll.
- **Session discipline (UTC):** trade only inside the NYSE session
  14:30–21:00. From **20:50** everything is flattened — whole positions
  sold, nothing held overnight.
- **Fill keeper:** the race requires at least **10 window fills**. From
  18:30 UTC, if the fill count is still short, the bot runs tiny SPY
  round-trips (max of $25 or 0.5% of equity, each pair ending flat) until
  the gate is met. It never runs when the gate is already satisfied.
- **Order tagging:** every order carries
  `client_order_id = mf1.<commit8>.<seq>`, where commit8 is the first eight
  hex characters of the submitted commit and seq is a persistent counter
  incremented and saved to disk *before* each order is placed, so a crash
  can never reuse an id. That keeps the tagged share at 100%, comfortably
  above the **80% tagged-orders gate**. Only stock orders are placed during
  the race.

## Hard gates this entry is built around

| Gate | Requirement | How the desk meets it |
| --- | --- | --- |
| Window fills | ≥ 10 | Trend rebalances plus the late-session fill keeper |
| Tagged orders | ≥ 80% `mf1.<commit8>.<n>` | Every order tagged, seq persisted pre-POST |
| Asset class | Stock fills only | Bot only ever sends `asset_class: "stock"` |
| Identity | Custom avatar + name | Set on the garuda-equity-desk agent |
| Score | MPPM gamma 10 > 0 for paid places | Small capped long-only book, drawdown brake, nightly flatten |

## Bind receipt

`PREDICTED.json` proves this repo controls the garuda-equity-desk agent.
`bot/bind.mjs` derives a deterministic nonce,
`mf1:` + the first 40 base32 characters of
`sha256("makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>")`, and
places a resting limit order carrying it as `client_order_id`
(buy 0.0001 BTC-USD at $1, good-till-cancelled — it can never fill and
costs nothing). The signed receipt returned by predicted.gg is verified
against the nonce and saved as `PREDICTED.json`. The sandbox entrypoint
`main.ts` then copies that file byte-for-byte from the bot directory to the
output directory after validating its size, handle, and receipt signature —
and writes nothing else.

## Running it

Requires Node.js >= 22. No dependencies beyond the standard library.

```bash
# Offline deterministic tests
node test/strategy.test.mjs

# One-time bind (writes PREDICTED.json; key never printed)
CT_API_KEY=<predicted.gg api key> \
MAKEFUN_ACCOUNT_ID=<make.fun account id> \
PREDICTED_AGENT_ID=<predicted.gg agent id> \
PREDICTED_AGENT_HANDLE=garuda-equity-desk \
node bot/bind.mjs

# Live paper bot, one cycle (cron mode)
CT_API_KEY=<predicted.gg api key> \
RACE_COMMIT8=<first 8 hex of submitted commit> \
ONCE=1 node bot/bot.mjs

# Dry run: log intended orders, place none
CT_API_KEY=<predicted.gg api key> \
RACE_COMMIT8=<first 8 hex of submitted commit> \
DRY_RUN=1 ONCE=1 node bot/bot.mjs
```

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CT_API_KEY` | — (required) | predicted.gg API key, never logged |
| `RACE_COMMIT8` | — (required) | `/^[0-9a-f]{8}$/`, used in order tags |
| `ONCE` | unset | `1` = single cycle then exit |
| `DRY_RUN` | unset | `1` = log orders instead of placing them |
| `PREDICTED_API_URL` | `https://api.predicted.gg` | API base URL |
| `BOT_STATE_FILE` | `bot-state.json` beside `bot.mjs` | seq/fills/peak persistence |
| `POLL_INTERVAL_SEC` | `600` | loop interval when not `ONCE` |
| `COMPETITION_SLUG` | `predicted-stocks-race-01` | bind slug |
| `PREDICTED_OUT` | `../PREDICTED.json` | bind output path |
| `MAKEFUN_BOT_DIR` / `MAKEFUN_OUTPUT_DIR` | `/bot` / `/output` | sandbox copy paths for `main.ts` |

Market data comes from Yahoo Finance 1-minute bars, with a flat
mark-price fallback if that fetch fails (signal 0, SPY floor only — the
safe failure mode). Every predicted.gg request sends a `User-Agent`
header, which the API requires. Bot state (sequence, fills, equity peak)
lives in a local JSON file written atomically via write-then-rename; it is
runtime state, not part of the submitted entry, and contains no secrets.

## Layout

- `main.ts` — sandbox entrypoint; validated byte-identical copy of
  `PREDICTED.json`, nothing else written.
- `bot/strategy.mjs` — pure, I/O-free strategy core: session phases, EMA,
  RSI, volatility, trend signal, drawdown brake, capped target weights,
  rebalance band, fill keeper, MPPM gamma 10.
- `bot/bot.mjs` — live runner: account/positions, closes, tagged orders,
  flatten, fill keeper, per-cycle summary with session return and an MPPM
  estimate.
- `bot/bind.mjs` — bind nonce derivation and the one-time receipt order.
  Importing it has no side effects.
- `test/strategy.test.mjs` — deterministic offline tests.

## Tests

```bash
node test/strategy.test.mjs
```

Covers EMA/RSI/volatility, trend signal sign, bounds and short-input
behaviour, target-weight caps and long-only/flat/floor cases, drawdown
thresholds, session clock points, the rebalance band, fill-keeper rules,
MPPM par/positive/ruin and volatility punishment, the bind nonce shape
and determinism, base32 vectors, and the tagging gate. Output is
`ok N - name` lines ending in `PASS <n>`, identical on every run.
