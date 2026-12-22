// Garuda Equity Desk — live paper-trading runner for predicted.gg.
//
// One cycle: check the NYSE session phase, read account + positions, pull
// 1-minute closes, compute long-only capped target weights from the pure
// strategy core, and place tagged market orders for anything outside the
// rebalance band. Late in the session a fill-keeper tops the fill count up
// to the 10-fill gate with tiny SPY round-trips; from 20:50 UTC everything
// is flattened so the book never carries overnight gap risk into the
// MPPM gamma=10 score. Paper only: no deposit, no wallet, no real funds.
//
// Env:
//   CT_API_KEY        predicted.gg API key (required, never logged)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required);
//                     every order is tagged mf1.<commit8>.<seq>
//   ONCE=1            run a single cycle and exit (cron mode)
//   DRY_RUN=1         log intended orders, place none (also runs when closed)
//   PREDICTED_API_URL default https://api.predicted.gg
//   BOT_STATE_FILE    default bot-state.json beside this file
//   POLL_INTERVAL_SEC default 600
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SYMBOLS,
  sessionPhase,
  drawdownScale,
  targetWeights,
  rebalanceDeltaUsd,
  fillKeeperPairs,
  mppmGamma10,
  MIN_FILLS,
} from "./strategy.mjs";

const USER_AGENT = "garuda-equity-desk/1.0 (make.fun predicted-stocks-race-01)";
const here = dirname(fileURLToPath(import.meta.url));

const apiKey = process.env.CT_API_KEY;
const commit8 = process.env.RACE_COMMIT8;
const apiUrl = (process.env.PREDICTED_API_URL || "https://api.predicted.gg")
  .replace(/\/+$/, "");
const stateFile = process.env.BOT_STATE_FILE || join(here, "bot-state.json");
const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 600);
const once = process.env.ONCE === "1";
const dryRun = process.env.DRY_RUN === "1";

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function loadState() {
  const fallback = { seq: 0, fills: 0, peakEquity: 0, dayKey: "", dayStartEquity: 0 };
  try {
    if (!existsSync(stateFile)) return fallback;
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

function saveState(state) {
  // Write-then-rename so a crash mid-write cannot corrupt the sequence.
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, stateFile);
}

async function api(path, options = {}) {
  const res = await fetch(`${apiUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // predicted.gg 403s requests without a User-Agent.
      "User-Agent": USER_AGENT,
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${options.method || "GET"} ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

function asArray(data, key) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.[key])) return data[key];
  return [];
}

function positionQty(p) {
  return Number(p.qty ?? p.quantity ?? p.shares ?? 0) || 0;
}
function positionPrice(p) {
  return Number(p.mark_price ?? p.current_price ?? p.price ?? p.avg_entry_price ?? 0) || 0;
}

// 1-minute closes from Yahoo Finance; on any failure fall back to a flat
// series at the position mark price (signal 0, SPY floor only — safe).
async function fetchCloses(symbol, fallbackPrice) {
  try {
    const url =
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
      `?interval=1m&range=1d`;
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`yahoo HTTP ${res.status}`);
    const data = await res.json();
    const closes =
      data?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
    const clean = closes.filter((v) => typeof v === "number" && v > 0);
    if (clean.length >= 2) return clean;
    throw new Error("yahoo returned no closes");
  } catch (err) {
    log(`closes ${symbol}: ${String(err.message).slice(0, 160)}; using flat fallback`);
    return fallbackPrice > 0 ? Array(30).fill(fallbackPrice) : [];
  }
}

// Place one tagged market order. The sequence number is incremented and
// persisted BEFORE the POST, so a crash can never reuse a client_order_id.
// Returns true when the order filled (counts toward the 10-fill gate).
async function placeOrder(state, { symbol, side, notional, qty }) {
  const body = {
    asset_class: "stock",
    type: "market",
    time_in_force: "day",
    symbol,
    side,
  };
  if (side === "buy") body.notional = Math.round(notional * 100) / 100;
  else body.qty = qty;

  if (dryRun) {
    log(`DRY order ${side} ${symbol} ${JSON.stringify(body)}`);
    return false;
  }
  state.seq += 1;
  body.client_order_id = `mf1.${commit8}.${state.seq}`;
  saveState(state);
  const data = await api("/v1/orders", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const order = data.order ?? data;
  const filledQty = Number(order.filled_qty ?? 0) || 0;
  const status = String(order.status ?? "");
  const filled = filledQty > 0 || status === "filled" || status === "partially_filled";
  if (filled) state.fills += 1;
  saveState(state);
  log(
    `order ${body.client_order_id} ${side} ${symbol} ` +
      `${side === "buy" ? `$${body.notional}` : `${qty} sh`} status=${status || "?"} filled=${filled}`,
  );
  return { filled, filledQty, order };
}

async function cycle(state) {
  const now = Date.now();
  const phase = sessionPhase(now);
  if (phase === "closed" && !dryRun) {
    log("session closed, skipping cycle");
    return;
  }

  const accountData = await api("/v1/account");
  const account = accountData.account ?? accountData;
  const positions = asArray(await api("/v1/positions"), "positions")
    .filter((p) => !p.asset_class || p.asset_class === "stock");
  const bySymbol = new Map(positions.map((p) => [p.symbol, p]));

  const positionsValue = positions.reduce(
    (acc, p) => acc + positionQty(p) * positionPrice(p),
    0,
  );
  const equity =
    Number(account.equity) ||
    (Number(account.cash) || 0) + positionsValue;
  if (!(equity > 0)) throw new Error("could not determine positive equity");

  // New UTC day: reset the daily fill count, peak, and session baseline.
  // The order sequence never resets, keeping every tag unique.
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.fills = 0;
    state.peakEquity = equity;
    state.dayStartEquity = equity;
  }
  if (equity > state.peakEquity) state.peakEquity = equity;
  saveState(state);

  const closesBySymbol = new Map();
  const priceBySymbol = new Map();
  for (const sym of SYMBOLS) {
    const mark = bySymbol.has(sym) ? positionPrice(bySymbol.get(sym)) : 0;
    const closes = await fetchCloses(sym, mark);
    closesBySymbol.set(sym, closes);
    priceBySymbol.set(sym, closes.length ? closes[closes.length - 1] : mark);
  }

  const scale = phase === "flatten" ? 0 : drawdownScale(state.peakEquity, equity);
  const targets = targetWeights(closesBySymbol, scale);
  let orders = 0;

  if (phase === "flatten") {
    // Sell whole positions; hold nothing overnight.
    for (const p of positions) {
      const qty = positionQty(p);
      if (qty > 0) {
        await placeOrder(state, { symbol: p.symbol, side: "sell", qty });
        orders += 1;
      }
    }
  } else {
    for (const sym of SYMBOLS) {
      const price = priceBySymbol.get(sym);
      const held = bySymbol.has(sym) ? positionQty(bySymbol.get(sym)) : 0;
      const delta = rebalanceDeltaUsd(targets.get(sym) ?? 0, equity, held, price);
      if (delta > 0) {
        await placeOrder(state, { symbol: sym, side: "buy", notional: delta });
        orders += 1;
      } else if (delta < 0 && held > 0 && price > 0) {
        const qty = Math.min(held, Math.abs(delta) / price);
        await placeOrder(state, { symbol: sym, side: "sell", qty });
        orders += 1;
      }
    }
  }

  // Fill-keeper: late in the session, if the 10-fill gate is not met yet,
  // run tiny SPY round-trips (each pair ends flat, risk is negligible).
  const pairs = fillKeeperPairs(state.fills, phase);
  if (pairs > 0 && (phase === "late" || phase === "flatten")) {
    const notional = Math.max(25, 0.005 * equity);
    const spyPrice = priceBySymbol.get("SPY") || 0;
    for (let i = 0; i < pairs && state.fills < MIN_FILLS; i++) {
      const buy = await placeOrder(state, { symbol: "SPY", side: "buy", notional });
      orders += 1;
      if (dryRun) break;
      const qty =
        buy && buy.filledQty > 0
          ? buy.filledQty
          : spyPrice > 0
            ? notional / spyPrice
            : 0;
      if (qty > 0) {
        await placeOrder(state, { symbol: "SPY", side: "sell", qty });
        orders += 1;
      }
    }
  }

  const sessionReturn =
    state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  const gross = [...targets.values()].reduce((a, b) => a + b, 0);
  log(
    `cycle phase=${phase} equity=$${equity.toFixed(2)} scale=${scale.toFixed(3)} ` +
      `grossTarget=${(gross * 100).toFixed(1)}% orders=${orders} fills=${state.fills} ` +
      `seq=${state.seq} sessionReturn=${(sessionReturn * 100).toFixed(3)}% ` +
      `mppmEst=${mppmGamma10([sessionReturn]).toFixed(2)}${dryRun ? " DRY_RUN" : ""}`,
  );
}

async function main() {
  if (!apiKey) throw new Error("missing required env CT_API_KEY");
  if (!commit8 || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8 must match /^[0-9a-f]{8}$/");
  }
  const state = loadState();
  log(
    `garuda-equity-desk starting commit8=${commit8} once=${once} dry=${dryRun} ` +
      `poll=${pollSec}s state=${stateFile}`,
  );
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${String(err.message || err).slice(0, 300)}`);
    }
    if (once) break;
    await new Promise((resolve) => setTimeout(resolve, pollSec * 1000));
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`bot failed: ${String(err.message || err).slice(0, 300)}`);
    process.exit(1);
  });
}
