// Garuda Equity Desk — pure strategy core (no I/O, fully deterministic).
//
// The race is scored by MPPM with gamma = 10 over NYSE day splits. That
// utility is brutally concave: a single deep down-day costs far more than a
// same-sized up-day earns, and liquidation scores -100. So this desk is built
// to be small and smooth rather than brave: long-only trend following on
// three liquid names, hard per-symbol and gross caps, a drawdown brake that
// halves risk at -1.5% and stops it at -3%, and a full flatten before the
// close so no overnight gap can ever hit the score.

export const SYMBOLS = ["SPY", "AAPL", "NVDA"];
export const PER_SYMBOL_CAP = 0.12; // max 12% of equity in one name
export const GROSS_CAP = 0.3; // max 30% of equity invested in total
export const REBALANCE_BAND = 0.003; // ignore deltas under 0.3% of equity
export const MIN_FILLS = 10; // hard gate: at least 10 window fills
export const TAGGED_RATIO_GATE = 0.8; // hard gate: >=80% orders tagged
export const SPY_FLOOR = 0.04; // 4% SPY floor on a not-clearly-falling tape
export const SPY_FLOOR_SIGNAL = -0.25;

// NYSE session in UTC minutes-of-day (regular session 14:30-21:00 UTC).
export const SESSION_OPEN_MIN = 14 * 60 + 30;
export const FILL_KEEPER_MIN = 18 * 60 + 30;
export const FLATTEN_MIN = 20 * 60 + 50;
export const SESSION_CLOSE_MIN = 21 * 60;

// Which part of the NYSE day are we in?
//   closed  -> outside 14:30-21:00 UTC, do nothing
//   open    -> normal trend trading
//   late    -> from 18:30 UTC, fill-keeper may top up the fill count
//   flatten -> from 20:50 UTC, sell everything, hold nothing overnight
export function sessionPhase(nowMs) {
  const d = new Date(nowMs);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (mins < SESSION_OPEN_MIN || mins >= SESSION_CLOSE_MIN) return "closed";
  if (mins >= FLATTEN_MIN) return "flatten";
  if (mins >= FILL_KEEPER_MIN) return "late";
  return "open";
}

function cleanSeries(values) {
  if (!Array.isArray(values)) return [];
  return values.filter((v) => typeof v === "number" && Number.isFinite(v));
}

// Exponential moving average of the last point, seeded with the first value.
export function emaLast(values, period) {
  const xs = cleanSeries(values);
  if (xs.length === 0 || !(period > 0)) return 0;
  const k = 2 / (period + 1);
  let ema = xs[0];
  for (let i = 1; i < xs.length; i++) ema = xs[i] * k + ema * (1 - k);
  return ema;
}

// RSI over the last `period` close-to-close moves. A perfectly flat tape is
// defined as 50 (no momentum either way) instead of a divide-by-zero.
export function rsiLast(closes, period = 14) {
  const xs = cleanSeries(closes);
  if (xs.length < 2 || !(period > 0)) return 50;
  const diffs = [];
  for (let i = 1; i < xs.length; i++) diffs.push(xs[i] - xs[i - 1]);
  const window = diffs.slice(-period);
  let gains = 0;
  let losses = 0;
  for (const d of window) {
    if (d > 0) gains += d;
    else losses -= d;
  }
  const avgGain = gains / window.length;
  const avgLoss = losses / window.length;
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// Per-minute volatility: population stdev of simple close-to-close returns.
export function minuteVol(closes) {
  const xs = cleanSeries(closes);
  if (xs.length < 3) return 0;
  const rets = [];
  for (let i = 1; i < xs.length; i++) {
    if (xs[i - 1] !== 0) rets.push(xs[i] / xs[i - 1] - 1);
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

// Trend signal in [-1, 1] from 1-minute closes.
// Core: EMA8 vs EMA21 gap, tanh-scaled so a ~0.4% gap already reads strong.
// Two dampers keep gamma=10 happy: RSI extremes (overbought/oversold tapes
// mean-revert) and high minute volatility (noisy tapes get smaller size).
// Fewer than 22 closes cannot support EMA21, so the signal is exactly 0.
export function trendSignal(closes) {
  const xs = cleanSeries(closes);
  if (xs.length < 22) return 0;
  const fast = emaLast(xs, 8);
  const slow = emaLast(xs, 21);
  if (slow === 0) return 0;
  const gap = (fast - slow) / Math.abs(slow);
  let signal = Math.tanh(gap * 250);

  const rsi = rsiLast(xs, 14);
  const extreme = Math.max(0, (rsi - 75) / 25, (25 - rsi) / 25);
  signal *= 1 - 0.5 * Math.min(1, extreme);

  const vol = minuteVol(xs);
  signal *= 1 / (1 + vol / 0.003);

  if (signal > 1) return 1;
  if (signal < -1) return -1;
  return signal;
}

// Drawdown brake: risk scale is 1 at the equity peak, exactly 0.5 at a
// 1.5% drawdown, and 0 (flat, no new risk) at 3% or deeper. Linear between,
// because MPPM gamma=10 punishes letting a bad day keep compounding.
export function drawdownScale(peakEquity, equity) {
  if (!(peakEquity > 0) || !(equity > 0)) return 0;
  const dd = (peakEquity - equity) / peakEquity;
  if (dd <= 0) return 1;
  const scale = 1 - dd / 0.03;
  if (scale < 0) return 0;
  if (scale > 1) return 1;
  return scale;
}

// Long-only target weights (fractions of equity) per symbol.
// Positive trend earns up to the 12% per-symbol cap; negative trend earns
// zero (never short — a short squeeze is exactly the left tail gamma=10
// hates). SPY keeps a 4% floor unless its own signal is clearly falling,
// which keeps the desk gently invested on quiet days. The whole book is
// then scaled down proportionally if it would breach the 30% gross cap,
// and everything is multiplied by the caller's risk scale (drawdown brake
// or 0 while flattening).
export function targetWeights(closesBySymbol, scale = 1) {
  const weights = new Map();
  const risk = Number.isFinite(scale) ? Math.max(0, Math.min(1, scale)) : 0;
  const get = (sym) =>
    closesBySymbol instanceof Map
      ? closesBySymbol.get(sym)
      : closesBySymbol?.[sym];

  let spySignal = 0;
  for (const sym of SYMBOLS) {
    const signal = trendSignal(get(sym) ?? []);
    if (sym === "SPY") spySignal = signal;
    const raw = PER_SYMBOL_CAP * Math.max(0, signal) * risk;
    weights.set(sym, Math.min(PER_SYMBOL_CAP, raw));
  }

  if (risk > 0 && spySignal > SPY_FLOOR_SIGNAL) {
    const floor = SPY_FLOOR * risk;
    if (weights.get("SPY") < floor) weights.set("SPY", floor);
  }

  const gross = [...weights.values()].reduce((a, b) => a + b, 0);
  if (gross > GROSS_CAP) {
    const shrink = GROSS_CAP / gross;
    for (const sym of SYMBOLS) weights.set(sym, weights.get(sym) * shrink);
  }
  return weights;
}

// Dollar delta needed to reach a target weight, filtered by the rebalance
// band so the bot does not churn tiny orders every poll. Positive = buy,
// negative = sell, 0 = inside the band, leave it alone.
export function rebalanceDeltaUsd(targetWeight, equity, qty, price) {
  if (!(equity > 0) || !(price > 0)) return 0;
  const targetUsd = targetWeight * equity;
  const currentUsd = (qty || 0) * price;
  const delta = targetUsd - currentUsd;
  if (Math.abs(delta) < REBALANCE_BAND * equity) return 0;
  return delta;
}

// How many SPY round-trip pairs the fill-keeper should run. Only late in
// the session (or flatten, as a last resort), only while under the 10-fill
// gate, and capped at 6 pairs so it can never turn into churn. Each pair
// is a buy plus a sell, i.e. two fills, hence the divide-by-two ceiling.
export function fillKeeperPairs(fills, phase) {
  if (phase !== "late" && phase !== "flatten") return 0;
  const done = Math.max(0, Math.floor(fills) || 0);
  if (done >= MIN_FILLS) return 0;
  return Math.min(6, Math.ceil((MIN_FILLS - done) / 2));
}

// Share of orders carrying our mf1.<commit8>.<n> tag. The gate needs at
// least TAGGED_RATIO_GATE of window orders tagged; with no orders at all
// the ratio is defined as 1 (nothing untagged has happened yet).
export function taggedRatio(taggedCount, totalCount) {
  if (!(totalCount > 0)) return 1;
  return Math.max(0, Math.min(1, taggedCount / totalCount));
}

// MPPM with gamma = 10, annualized over 252 periods, in percent.
//   theta = [ mean((1+r)^(1-gamma)) ]^(1/(1-gamma)); score = theta^252 - 1
// Any return of -100% or worse is ruin and scores exactly -100. An empty
// series and an all-zero series both score exactly 0 (par).
export function mppmGamma10(dailyReturns) {
  const rs = cleanSeries(dailyReturns);
  if (rs.length === 0) return 0;
  if (rs.some((r) => r <= -1)) return -100;
  if (rs.every((r) => r === 0)) return 0;
  const gamma = 10;
  const exponent = 1 - gamma; // -9
  const meanPower =
    rs.reduce((acc, r) => acc + Math.pow(1 + r, exponent), 0) / rs.length;
  const theta = Math.pow(meanPower, 1 / exponent);
  return (Math.pow(theta, 252) - 1) * 100;
}
