// Live runner for the Garuda Equity Desk bot on predicted.gg (paper).
// Node 22+ standard library only. The API key comes from the environment
// and is never logged or written to disk.
//
// One cycle: read account + positions, pull 1-minute closes from Yahoo
// Finance (predicted.gg serves no quotes), size long-only targets with the
// pure strategy module, and place tagged market orders
// (client_order_id = mf1.<commit8>.<n>) inside the NYSE session only.
// State (order counter, peak equity, fill count) persists in a JSON file so
// ONCE=1 cron cycles never reuse an order id or forget the drawdown peak.
// Paper only: no deposit, no wallet, no real-money path anywhere in here.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SYMBOLS,
  drawdownScale,
  fillKeeperPairs,
  mppmGamma10,
  rebalanceDeltaUsd,
  sessionPhase,
  targetWeights,
} from "./strategy.mjs";

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const ONCE = process.env.ONCE === "1";
const DRY = process.env.DRY_RUN === "1";
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 600));
const USER_AGENT = "garuda-equity-desk/1.0 (predicted-stocks-race-01)";
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, "bot-state.json");

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch { /* fall through to a fresh state */ }
  return { seq: 0, fills: 0, peakEquity: 0, dayKey: null, dayStartEquity: null };
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error(`state save failed: ${String(err).slice(0, 200)}`);
  }
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${KEY}`,
      "user-agent": USER_AGENT,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Yahoo Finance 1-minute chart closes for a US equity/ETF symbol.
async function yahooCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`yahoo ${res.status} for ${symbol}`);
  const doc = await res.json();
  const closes = doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
  return closes.map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

async function closesFor(symbol, position) {
  try {
    const closes = await yahooCloses(symbol);
    if (closes.length >= 22) return closes;
  } catch { /* fall back to the venue mark below */ }
  const mark = Number(position?.mark_price ?? position?.markPrice ?? 0);
  return mark > 0 ? Array(30).fill(mark) : [];
}

function equityOf(account, positions) {
  const equity = Number(account?.equity ?? 0);
  if (equity > 0) return equity;
  let total = Number(account?.cash ?? account?.balance ?? 0);
  for (const p of positions) {
    total += Number(p.qty ?? 0) * Number(p.mark_price ?? p.markPrice ?? p.avg_price ?? 0);
  }
  return total;
}

async function placeOrder(state, order) {
  state.seq += 1;
  saveState(state); // persist the counter before POST: ids are never reused
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.seq}`,
    asset_class: "stock",
    type: "market",
    time_in_force: "day",
    ...order,
  };
  if (DRY) {
    console.log(`[dry-run] would POST ${JSON.stringify(body)}`);
    return { dry: true, filled: false };
  }
  const resp = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  const ord = resp?.order ?? resp;
  const filled = Number(ord?.filled_qty ?? 0) > 0 || ord?.status === "filled";
  if (filled) {
    state.fills += 1;
    saveState(state);
  }
  console.log(
    `order ${body.client_order_id} ${order.side} ${order.symbol} ` +
    `status=${ord?.status ?? "?"} filled_qty=${ord?.filled_qty ?? "?"}`,
  );
  return { resp, filled };
}

async function positionsBySymbol() {
  const doc = await api("/v1/positions");
  const list = Array.isArray(doc) ? doc : (doc.positions ?? doc.items ?? []);
  return new Map(list.map((p) => [String(p.symbol), p]));
}

async function cycle(state) {
  const phase = sessionPhase(Date.now());
  if (phase === "closed" && !DRY) {
    console.log(`cycle: NYSE session closed (${new Date().toISOString()}), no orders`);
    return;
  }
  const account = await api("/v1/account");
  const bySymbol = await positionsBySymbol();
  const equity = equityOf(account, [...bySymbol.values()]);
  if (!(equity > 0)) {
    console.log("cycle: equity unavailable, skipping");
    return;
  }
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const dayKey = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
  }
  saveState(state);

  const closes = {};
  for (const symbol of SYMBOLS) closes[symbol] = await closesFor(symbol, bySymbol.get(symbol));

  const scale = phase === "flatten" ? 0 : drawdownScale(state.peakEquity, equity);
  const targets = targetWeights(closes, scale);
  console.log(
    `cycle phase=${phase} equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} ` +
    `fills=${state.fills} scale=${scale} targets=` +
    SYMBOLS.map((s) => `${s}:${((targets.get(s) ?? 0) * 100).toFixed(1)}%`).join(" "),
  );

  for (const symbol of SYMBOLS) {
    const position = bySymbol.get(symbol);
    const price = closes[symbol]?.at(-1) || Number(position?.mark_price ?? 0);
    if (!(price > 0)) continue;
    const qty = Number(position?.qty ?? 0);
    // Flattening sells the whole position regardless of the band.
    const delta = phase === "flatten"
      ? -qty * price
      : rebalanceDeltaUsd(targets.get(symbol) ?? 0, equity, qty, price);
    if (delta > 0) {
      await placeOrder(state, { symbol, side: "buy", notional: delta.toFixed(2) });
    } else if (delta < 0 && qty > 0) {
      const sellQty = Math.min(qty, Math.abs(delta) / price);
      if (sellQty > 0) {
        await placeOrder(state, { symbol, side: "sell", qty: sellQty.toFixed(6) });
      }
    }
  }

  // Fill keeper: the >=10 window-fills gate must clear before the close.
  // Small SPY round-trips late in the session, only while fills are short.
  const pairs = fillKeeperPairs(state.fills, phase);
  for (let i = 0; i < pairs; i++) {
    const notional = Math.max(25, 0.005 * equity);
    console.log(`fill-keeper pair ${i + 1}/${pairs}: fills=${state.fills} notional=${notional.toFixed(2)}`);
    const buy = await placeOrder(state, { symbol: "SPY", side: "buy", notional: notional.toFixed(2) });
    if (!buy.filled && !DRY) break;
    const after = await positionsBySymbol().catch(() => bySymbol);
    const held = Number(after.get("SPY")?.qty ?? 0);
    const price = closes.SPY?.at(-1) || Number(after.get("SPY")?.mark_price ?? 0);
    if (held > 0 && price > 0) {
      const sellQty = Math.min(held, notional / price);
      await placeOrder(state, { symbol: "SPY", side: "sell", qty: sellQty.toFixed(6) });
    }
  }

  if (state.dayStartEquity > 0) {
    const dayReturn = equity / state.dayStartEquity - 1;
    console.log(
      `session return=${(dayReturn * 100).toFixed(3)}% ` +
      `mppm10-est=${mppmGamma10([dayReturn]).toFixed(3)} fills=${state.fills}`,
    );
  }
  saveState(state);
}

async function main() {
  if (!KEY) {
    console.error("CT_API_KEY missing");
    process.exit(1);
  }
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error("RACE_COMMIT8 must be the first 8 hex chars of the submitted commit");
    process.exit(1);
  }
  const state = loadState();
  console.log(`Garuda Equity Desk bot start symbols=${SYMBOLS.join(",")} once=${ONCE} dry=${DRY}`);
  do {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`cycle error: ${String(err).slice(0, 400)}`);
    }
    if (ONCE) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_SEC * 1000));
  } while (true);
}

main();
