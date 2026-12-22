// Garuda Equity Desk — deterministic offline tests for the strategy core
// and the bind nonce. No network, no clock dependence beyond fixed UTC
// timestamps, no randomness: two runs must print byte-identical output.
import assert from "node:assert/strict";
import {
  SYMBOLS,
  PER_SYMBOL_CAP,
  GROSS_CAP,
  MIN_FILLS,
  TAGGED_RATIO_GATE,
  sessionPhase,
  emaLast,
  rsiLast,
  minuteVol,
  trendSignal,
  drawdownScale,
  targetWeights,
  rebalanceDeltaUsd,
  fillKeeperPairs,
  taggedRatio,
  mppmGamma10,
} from "../bot/strategy.mjs";
import { base32Lower, computeBindNonce } from "../bot/bind.mjs";

let n = 0;
function check(name, fn) {
  fn();
  n += 1;
  console.log(`ok ${n} - ${name}`);
}
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

const rising = Array.from({ length: 60 }, (_, i) => 100 + i * 0.1);
const falling = Array.from({ length: 60 }, (_, i) => 106 - i * 0.1);
const flat = Array(60).fill(100);
const choppy = Array.from({ length: 60 }, (_, i) => 100 + (i % 2 ? 1 : -1));

check("symbols and hard-gate constants", () => {
  assert.deepEqual(SYMBOLS, ["SPY", "AAPL", "NVDA"]);
  assert.equal(PER_SYMBOL_CAP, 0.12);
  assert.equal(GROSS_CAP, 0.3);
  assert.equal(MIN_FILLS, 10);
  assert.equal(TAGGED_RATIO_GATE, 0.8);
});

check("emaLast of a constant series is the constant", () => {
  assert.ok(approx(emaLast(flat, 8), 100));
  assert.ok(approx(emaLast(flat, 21), 100));
  assert.equal(emaLast([], 8), 0);
});

check("emaLast tracks a rising series below the last price", () => {
  const ema = emaLast(rising, 8);
  assert.ok(ema > 100 && ema < rising[rising.length - 1]);
  assert.ok(emaLast(rising, 8) > emaLast(rising, 21));
});

check("rsiLast rising is 100, falling is 0, flat is 50", () => {
  assert.equal(rsiLast(rising), 100);
  assert.equal(rsiLast(falling), 0);
  assert.equal(rsiLast(flat), 50);
});

check("minuteVol is 0 on flat and positive on choppy", () => {
  assert.equal(minuteVol(flat), 0);
  assert.ok(minuteVol(choppy) > 0.01);
  assert.equal(minuteVol([100]), 0);
});

check("trendSignal sign follows the tape", () => {
  assert.ok(trendSignal(rising) > 0.2);
  assert.ok(trendSignal(falling) < -0.2);
  assert.equal(trendSignal(flat), 0);
});

check("trendSignal is bounded and needs 22 closes", () => {
  for (const series of [rising, falling, flat, choppy]) {
    const s = trendSignal(series);
    assert.ok(s >= -1 && s <= 1);
  }
  assert.equal(trendSignal(rising.slice(0, 21)), 0);
  assert.equal(trendSignal([]), 0);
});

check("targetWeights respect caps and stay long-only", () => {
  const w = targetWeights({ SPY: rising, AAPL: rising, NVDA: rising }, 1);
  let gross = 0;
  for (const sym of SYMBOLS) {
    assert.ok(w.get(sym) >= 0, `${sym} long-only`);
    assert.ok(w.get(sym) <= PER_SYMBOL_CAP + 1e-12, `${sym} per-symbol cap`);
    gross += w.get(sym);
  }
  assert.ok(gross <= GROSS_CAP + 1e-12, "gross cap");
  assert.ok(gross > 0.1, "rising tape is meaningfully invested");
});

check("falling tape goes completely flat", () => {
  const w = targetWeights({ SPY: falling, AAPL: falling, NVDA: falling }, 1);
  for (const sym of SYMBOLS) assert.equal(w.get(sym), 0);
});

check("quiet tape keeps the 4% SPY floor only", () => {
  const w = targetWeights({ SPY: flat, AAPL: flat, NVDA: flat }, 1);
  assert.ok(approx(w.get("SPY"), 0.04));
  assert.equal(w.get("AAPL"), 0);
  assert.equal(w.get("NVDA"), 0);
});

check("zero risk scale means zero weights, floor included", () => {
  const w = targetWeights({ SPY: rising, AAPL: rising, NVDA: rising }, 0);
  for (const sym of SYMBOLS) assert.equal(w.get(sym), 0);
});

check("drawdownScale halves at 1.5% and stops at 3%", () => {
  assert.equal(drawdownScale(100, 100), 1);
  assert.equal(drawdownScale(100, 101), 1);
  assert.ok(approx(drawdownScale(100, 98.5), 0.5));
  assert.ok(approx(drawdownScale(100, 97), 0));
  assert.equal(drawdownScale(100, 90), 0);
  assert.ok(drawdownScale(100, 99) > 0.5 && drawdownScale(100, 99) < 1);
});

check("sessionPhase follows the NYSE UTC clock", () => {
  const at = (h, m) => sessionPhase(Date.UTC(2026, 11, 22, h, m));
  assert.equal(at(14, 29), "closed");
  assert.equal(at(14, 30), "open");
  assert.equal(at(18, 29), "open");
  assert.equal(at(18, 30), "late");
  assert.equal(at(20, 49), "late");
  assert.equal(at(20, 50), "flatten");
  assert.equal(at(20, 59), "flatten");
  assert.equal(at(21, 0), "closed");
  assert.equal(at(3, 0), "closed");
});

check("rebalanceDeltaUsd applies the 0.3% band", () => {
  assert.equal(rebalanceDeltaUsd(0.1, 10000, 0, 100), 1000);
  assert.equal(rebalanceDeltaUsd(0.1, 10000, 10, 100), 0);
  assert.equal(rebalanceDeltaUsd(0.1001, 10000, 10, 100), 0);
  assert.equal(rebalanceDeltaUsd(0, 10000, 10, 100), -1000);
  assert.equal(rebalanceDeltaUsd(0.1, 0, 0, 100), 0);
});

check("fillKeeperPairs only late/flatten and only under the gate", () => {
  assert.equal(fillKeeperPairs(0, "open"), 0);
  assert.equal(fillKeeperPairs(0, "closed"), 0);
  assert.equal(fillKeeperPairs(10, "late"), 0);
  assert.equal(fillKeeperPairs(12, "late"), 0);
  assert.equal(fillKeeperPairs(9, "late"), 1);
  assert.equal(fillKeeperPairs(3, "late"), 4);
  assert.equal(fillKeeperPairs(0, "late"), 5);
  assert.equal(fillKeeperPairs(0, "flatten"), 5);
});

check("mppmGamma10 par, positive, negative, ruin", () => {
  assert.equal(mppmGamma10([]), 0);
  assert.equal(mppmGamma10([0, 0, 0]), 0);
  assert.ok(mppmGamma10([0.001]) > 0);
  assert.ok(mppmGamma10([-0.001]) < 0);
  assert.equal(mppmGamma10([0.01, -1]), -100);
  assert.equal(mppmGamma10([-1.5]), -100);
});

check("mppmGamma10 punishes volatility at gamma 10", () => {
  // A +2%/-2% round trip loses money and scores far below par.
  assert.ok(mppmGamma10([0.02, -0.02]) < mppmGamma10([0, 0]));
  // Same mean, smoother path scores higher.
  assert.ok(mppmGamma10([0.001, 0.001]) > mppmGamma10([0.011, -0.009]));
});

check("base32Lower matches RFC 4648 vectors, lowercase unpadded", () => {
  assert.equal(base32Lower(Buffer.from("f")), "my");
  assert.equal(base32Lower(Buffer.from("fo")), "mzxq");
  assert.equal(base32Lower(Buffer.from("foo")), "mzxw6");
  assert.equal(base32Lower(Buffer.alloc(0)), "");
});

check("bind nonce shape and determinism", () => {
  const nonce = computeBindNonce(
    "predicted-stocks-race-01",
    "account-123",
    "agent-456",
  );
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(
    nonce,
    computeBindNonce("predicted-stocks-race-01", "account-123", "agent-456"),
  );
  assert.notEqual(
    nonce,
    computeBindNonce("other-slug", "account-123", "agent-456"),
  );
  assert.notEqual(
    nonce,
    computeBindNonce("predicted-stocks-race-01", "account-999", "agent-456"),
  );
});

check("taggedRatio measures the 80% tagging gate", () => {
  assert.equal(taggedRatio(0, 0), 1);
  assert.equal(taggedRatio(8, 10), 0.8);
  assert.ok(taggedRatio(7, 10) < TAGGED_RATIO_GATE);
  assert.equal(taggedRatio(10, 10), 1);
});

console.log(`PASS ${n}`);
