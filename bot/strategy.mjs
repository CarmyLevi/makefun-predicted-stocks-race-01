// Pure signal + sizing math for the Garuda Equity Desk stocks race bot.
// No I/O in this module: bot.mjs feeds it closes and account state.
//
// Scoring context: annualized MPPM(gamma=10) over NYSE day splits. Gamma 10
// punishes variance roughly (gamma/2)*sigma^2, so the desk trades small,
// long-only, and smooth: a continuous trend signal, hard exposure caps, and
// a drawdown brake that takes exposure to zero well before any liquidation
// (a liquidation scores the -100 floor). Beating cash par (MPPM > 0) is
// required for any paid place, so the SPY floor keeps quiet drift working.

export const SYMBOLS = ["SPY", "AAPL", "NVDA"];
export const PER_SYMBOL_CAP = 0.12; // max 12% of equity in one name
export const GROSS_CAP = 0.30; // max 30% gross exposure
export const REBALANCE_BAND = 0.003; // ignore deltas under 0.3% of equity
export const MIN_FILLS = 10; // hard gate: window_fills >= 10
export const TAGGED_RATIO_GATE = 0.8; // hard gate: tagged / accepted >= 80%

// NYSE regular session in UTC for the race day (EST, UTC-5).
export const SESSION_OPEN_MIN = 14 * 60 + 30; // 14:30Z
export const SESSION_CLOSE_MIN = 21 * 60; // 21:00Z
export const FLATTEN_MIN = 20 * 60 + 50; // flatten from 20:50Z
export const FILL_KEEPER_MIN = 18 * 60 + 30; // top up fills from 18:30Z

export function utcMinutes(nowMs) {
  const d = new Date(nowMs);
  return d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
}

export function sessionPhase(nowMs) {
  const m = utcMinutes(nowMs);
  if (m < SESSION_OPEN_MIN || m >= SESSION_CLOSE_MIN) return "closed";
  if (m >= FLATTEN_MIN) return "flatten";
  if (m >= FILL_KEEPER_MIN) return "late";
  return "open";
}

export function emaLast(values, period) {
  if (!Array.isArray(values) || values.length === 0 || period < 1) return NaN;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

export function rsiLast(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function minuteVol(values, lookback = 60) {
  if (!Array.isArray(values) || values.length < 3) return 0;
  const tail = values.slice(-(lookback + 1));
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0 && tail[i] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Continuous trend signal in [-1, 1] from 1-minute closes.
// EMA(8) vs EMA(21) gap, RSI extremes damped, high minute-vol shrunk.
export function trendSignal(closes) {
  if (!Array.isArray(closes) || closes.length < 22) return 0;
  const price = closes[closes.length - 1];
  if (!(price > 0)) return 0;
  const gap = (emaLast(closes, 8) - emaLast(closes, 21)) / price;
  let signal = Math.tanh(gap * 300);
  const rsi = rsiLast(closes, 14);
  if (signal > 0 && rsi > 72) signal *= Math.max(0.3, 1 - (rsi - 72) / 40);
  if (signal < 0 && rsi < 28) signal *= Math.max(0.3, 1 - (28 - rsi) / 40);
  const vol = minuteVol(closes, 60);
  if (vol > 0) signal *= Math.min(1, 0.0018 / vol);
  return Math.max(-1, Math.min(1, signal));
}

// Drawdown brake versus the session peak equity.
export function drawdownScale(peakEquity, equity) {
  if (!(peakEquity > 0) || !(equity >= 0)) return 1;
  const dd = Math.max(0, (peakEquity - equity) / peakEquity);
  if (dd >= 0.03) return 0;
  if (dd >= 0.015) return 0.5;
  return 1;
}

// Long-only target weights (fraction of equity) per symbol.
// SPY gets a small floor while the tape is not clearly falling, so the desk
// participates in a quiet up-drift instead of sitting at exactly par.
export function targetWeights(closesBySymbol, scale = 1) {
  const weights = new Map();
  for (const symbol of SYMBOLS) {
    const signal = trendSignal(closesBySymbol[symbol] ?? []);
    let weight = signal > 0 ? signal * PER_SYMBOL_CAP : 0;
    if (symbol === "SPY" && signal > -0.25) weight = Math.max(weight, 0.04);
    weights.set(symbol, weight * scale);
  }
  let gross = 0;
  for (const w of weights.values()) gross += Math.abs(w);
  if (gross > GROSS_CAP) {
    const shrink = GROSS_CAP / gross;
    for (const [symbol, w] of weights) weights.set(symbol, w * shrink);
  }
  return weights;
}

// Signed USD delta to reach a target weight, or 0 inside the no-churn band.
export function rebalanceDeltaUsd(targetWeight, equity, currentQty, price) {
  if (!(equity > 0) || !(price > 0)) return 0;
  const delta = targetWeight * equity - currentQty * price;
  return Math.abs(delta) < REBALANCE_BAND * equity ? 0 : delta;
}

// How many small round-trips the fill keeper still owes the fills gate.
export function fillKeeperPairs(fills, phase) {
  if (phase !== "late" && phase !== "flatten") return 0;
  if (fills >= MIN_FILLS) return 0;
  return Math.min(6, Math.ceil((MIN_FILLS - fills) / 2));
}

export function mppmGamma10(dailyReturns, periodsPerYear = 252, gamma = 10) {
  const rs = (dailyReturns ?? []).filter((r) => Number.isFinite(r));
  if (rs.length === 0) return 0;
  let sum = 0;
  for (const r of rs) {
    if (1 + r <= 0) return -100;
    sum += Math.pow(1 + r, 1 - gamma);
  }
  return (periodsPerYear / (1 - gamma)) * Math.log(sum / rs.length) + 0;
}
