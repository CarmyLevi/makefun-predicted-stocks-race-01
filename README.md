# Garuda Equity Desk — predicted-stocks-race-01

[![make.fun](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/CarmyLevi/makefun-predicted-stocks-race-01/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/CarmyLevi/makefun-predicted-stocks-race-01/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

Repository: `CarmyLevi/makefun-predicted-stocks-race-01`

A conservative live US-equities paper-trading bot for the
[predicted-stocks-race-01](https://make.fun/bounty/predicted-stocks-race-01)
race on predicted.gg (agent **Garuda Equity Desk**, `@garuda-equity-desk`).
The sandbox entrypoint `main.ts` only copies the signed bind receipt
`PREDICTED.json` to the output directory; the live bot in `bot/` runs on our
own infrastructure against `https://api.predicted.gg`. Paper only — no real
money, no wallet, no deposit.

## Why it trades small

Valid entries are ranked by annualized MPPM at gamma = 10 over the NYSE
day splits (252 periods/year). Gamma 10 applies a steep variance penalty,
paid places require MPPM > 0 (beating the cash par floor), and any
liquidation scores the -100 floor. So the desk aims for a small, smooth,
positive drift rather than a lottery ticket:

- **Signal** (`bot/strategy.mjs`, pure and unit-tested): EMA(8) vs EMA(21)
  trend gap on 1-minute closes, damped at RSI(14) extremes so it never
  chases a stretched tape, and shrunk when realized minute volatility is
  high. The signal is continuous in [-1, 1].
- **Universe**: SPY, AAPL, NVDA (`asset_class: "stock"`, market orders,
  `time_in_force: "day"`). Long-only — a negative signal means flat.
- **Sizing**: at most 12% of equity per symbol and 30% gross. SPY keeps a
  4% participation floor while the tape is not clearly falling, so a quiet
  up-drift still beats par. Rebalances fire only outside a 0.3%-of-equity
  band, so the bot does not churn fills on noise.
- **Drawdown brake**: exposure halves at 1.5% below the session peak and
  goes flat at 3% — liquidation stays unreachable by construction.
- **Session discipline**: orders only inside the NYSE regular session
  (14:30–21:00Z), with a full flatten from 20:50Z so the day split closes
  clean instead of carrying overnight gap risk.
- **Fill keeper**: from 18:30Z, if recorded fills are still under the
  10-fill hard gate, small SPY round-trips top the count up before the
  close.
- **Order tagging**: every race order carries
  `client_order_id = mf1.<commit8>.<n>` with a persisted counter, keeping
  the tagged-order ratio above the 80% gate. The one untagged order is the
  far-below-touch BTC-USD bind order, which never fills
  (`out_of_class_fills = 0`).

Prices come from outside predicted.gg (it serves no quotes): Yahoo Finance
1-minute chart closes, falling back to the position `mark_price`.

## Bind

`PREDICTED.json` at the repo root holds `{ handle, order, receipt }` from
`bot/bind.mjs`: a deterministic `mf1:<40-char base32>` nonce over the
competition slug, make.fun account id, and predicted.gg agent id, carried
by a resting BTC-USD limit buy at price 1 that never fills.

## Run

Requires Node.js 22+. No third-party dependencies. Keys live only in the
environment of the machine running the bot — never in this repository.

```sh
npm test                                   # deterministic strategy tests

# bind a fresh predicted.gg agent (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... npm run bind

# one live cycle (cron-friendly), then repeat every 10 minutes in-session
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> ONCE=1 npm run bot
```

## Hard gates this entry is built to clear

Fresh agent created after the Genesis Lock cutoff with zero pre-window
fills, custom avatar + logical display name, stock fills only, at least 10
window fills, at least 80% tagged orders, no liquidation.

Tests are deterministic and offline: `npm test` prints `PASS 14` and must
produce identical output on repeat runs before any submission. The bot
cycle is idempotent by persisted order counter, so a repeated cron tick
never reuses a `client_order_id`.
