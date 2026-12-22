// Deterministic unit tests for the Garuda Equity Desk strategy + bind nonce.
// Run: node test/strategy.test.mjs  (prints PASS <n>, exits non-zero on fail)
// Offline and deterministic: identical output on every repeat run.
import assert from "node:assert/strict";
import {
  GROSS_CAP,
  PER_SYMBOL_CAP,
  TAGGED_RATIO_GATE,
  drawdownScale,
  emaLast,
  fillKeeperPairs,
  minuteVol,
  mppmGamma10,
  rebalanceDeltaUsd,
  rsiLast,
  sessionPhase,
  targetWeights,
  trendSignal,
} from "../bot/strategy.mjs";
import { base32Lower, computeBindNonce } from "../bot/bind.mjs";

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const rising = Array.from({ length: 80 }, (_, i) => 100 + i * 0.08);
const falling = Array.from({ length: 80 }, (_, i) => 120 - i * 0.08);
const flat = Array(80).fill(100);

check("ema tracks a rising series below the last price", () => {
  const ema = emaLast(rising, 8);
  assert.ok(ema > rising[0] && ema < rising.at(-1));
  assert.equal(emaLast([], 8) !== emaLast([], 8), true); // NaN on empty
});

check("rsi saturates on one-way series and sits at 50 when flat", () => {
  assert.equal(rsiLast(rising), 100);
  assert.equal(rsiLast(falling), 0);
  assert.equal(rsiLast(flat), 50);
  assert.equal(rsiLast([1, 2, 3]), 50);
});

check("minute vol is zero flat and positive when prices move", () => {
  assert.equal(minuteVol(flat), 0);
  assert.ok(minuteVol(rising) > 0);
  assert.equal(minuteVol([100]), 0);
});

check("trend signal sign follows the tape and stays bounded", () => {
  assert.ok(trendSignal(rising) > 0);
  assert.ok(trendSignal(falling) < 0);
  assert.equal(trendSignal(flat), 0);
  assert.equal(trendSignal([1, 2, 3]), 0);
  assert.ok(Math.abs(trendSignal(rising)) <= 1);
});

check("target weights respect per-symbol and gross caps, long only", () => {
  const weights = targetWeights({ SPY: rising, AAPL: rising, NVDA: rising });
  let gross = 0;
  for (const w of weights.values()) {
    assert.ok(w >= 0 && w <= PER_SYMBOL_CAP + 1e-12);
    gross += w;
  }
  assert.ok(gross <= GROSS_CAP + 1e-12);
});

check("falling tape means flat except no SPY floor", () => {
  const weights = targetWeights({ SPY: falling, AAPL: falling, NVDA: falling });
  for (const w of weights.values()) assert.equal(w, 0);
});

check("quiet tape keeps the small SPY participation floor", () => {
  const weights = targetWeights({ SPY: flat, AAPL: flat, NVDA: flat });
  assert.ok(Math.abs(weights.get("SPY") - 0.04) < 1e-12);
  assert.equal(weights.get("AAPL"), 0);
});

check("drawdown brake halves at 1.5% and stops at 3%", () => {
  assert.equal(drawdownScale(100000, 100000), 1);
  assert.equal(drawdownScale(100000, 98400), 0.5);
  assert.equal(drawdownScale(100000, 96900), 0);
  assert.equal(drawdownScale(0, 100), 1);
});

check("session phases follow the NYSE UTC clock", () => {
  const at = (h, m) => Date.UTC(2026, 11, 22, h, m);
  assert.equal(sessionPhase(at(13, 0)), "closed");
  assert.equal(sessionPhase(at(14, 30)), "open");
  assert.equal(sessionPhase(at(17, 0)), "open");
  assert.equal(sessionPhase(at(19, 0)), "late");
  assert.equal(sessionPhase(at(20, 55)), "flatten");
  assert.equal(sessionPhase(at(21, 0)), "closed");
});

check("rebalance band suppresses churn, real deltas pass", () => {
  assert.equal(rebalanceDeltaUsd(0.05, 100000, 9.9, 500), 0); // $50 < $300 band
  assert.ok(rebalanceDeltaUsd(0.12, 100000, 0, 500) > 0);
  assert.ok(rebalanceDeltaUsd(0, 100000, 10, 500) < 0);
  assert.equal(rebalanceDeltaUsd(0.1, 0, 0, 500), 0);
});

check("fill keeper only tops up late and only while short", () => {
  assert.equal(fillKeeperPairs(3, "open"), 0);
  assert.equal(fillKeeperPairs(10, "late"), 0);
  assert.equal(fillKeeperPairs(9, "late"), 1);
  assert.equal(fillKeeperPairs(0, "late"), 5);
  assert.equal(fillKeeperPairs(0, "flatten"), 5);
});

check("mppm gamma10: par at zero, positive above, -100 on ruin", () => {
  assert.equal(mppmGamma10([0, 0]), 0);
  assert.ok(mppmGamma10([0.002, 0.001]) > 0);
  assert.ok(mppmGamma10([-0.002, 0.001]) < 0);
  assert.equal(mppmGamma10([-1]), -100);
  assert.equal(mppmGamma10([]), 0);
});

check("bind nonce shape and determinism", () => {
  const nonce = computeBindNonce("predicted-stocks-race-01", "acct-1", "agt_x");
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce("predicted-stocks-race-01", "acct-1", "agt_x"));
  assert.notEqual(nonce, computeBindNonce("predicted-stocks-race-01", "acct-2", "agt_x"));
  assert.equal(base32Lower(Buffer.from([0])), "aa");
});

check("tagged ratio gate constant matches the race rules", () => {
  assert.equal(TAGGED_RATIO_GATE, 0.8);
});
console.log(`PASS ${passed}`);
