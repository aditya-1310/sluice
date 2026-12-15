import assert from "node:assert/strict";
import { test } from "node:test";
import { mulberry32 } from "../stats/rng.ts";
import { compareSamples, groupMedians, mannWhitneyP, median } from "./compare.ts";

test("median of odd and even counts", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]), /no samples/);
});

test("a clear improvement: the whole interval is below zero", () => {
  const before = [100, 102, 98, 101, 99, 100, 103];
  const after = [80, 82, 79, 81, 80, 78, 83];
  const result = compareSamples(before, after, { seed: 1 });
  assert.equal(result.change, -20);
  assert.ok(result.low < 0 && result.high < 0, `interval ${result.low}..${result.high}`);
  assert.equal(result.verdict, "faster");
});

test("noise: overlapping samples give a large p, so no claim is made", () => {
  const before = [100, 104, 96, 101, 99, 103, 97];
  const after = [101, 98, 103, 97, 100, 99, 102];
  const result = compareSamples(before, after, { seed: 1 });
  assert.ok(result.p >= 0.05, `p ${result.p}`);
  assert.equal(result.verdict, "no clear difference");
});

test("a clear regression is called a regression", () => {
  assert.equal(compareSamples([10, 11, 10, 9, 10], [20, 21, 19, 20, 22], { seed: 1 }).verdict, "slower");
});

test("the same seed gives the same interval; too few samples are refused", () => {
  const a = compareSamples([5, 6, 7, 5, 6], [4, 5, 4, 5, 4], { seed: 9 });
  const b = compareSamples([5, 6, 7, 5, 6], [4, 5, 4, 5, 4], { seed: 9 });
  assert.deepEqual(a, b);
  assert.throws(() => compareSamples([1, 2], [1, 2, 3, 4, 5]), /at least 5/);
});

test("a change smaller than the minimum that matters is not claimed, even when p is small", () => {
  const before = [100.0, 100.1, 100.0, 100.1, 100.0, 100.1, 100.0];
  const after = [99.6, 99.7, 99.6, 99.7, 99.6, 99.7, 99.6];
  const result = compareSamples(before, after, { seed: 1, minRelative: 0.01 });
  assert.ok(result.p < 0.05, `p ${result.p}`);
  assert.equal(result.verdict, "no clear difference");
});

test("rounds from one process are reduced to that process's median", () => {
  // Rounds inside one process share its JIT and heap state, so only the processes are independent.
  assert.deepEqual(groupMedians([1, 2, 3, 10, 30, 20], 3), [2, 20]);
  assert.deepEqual(groupMedians([4, 5], 1), [4, 5]);
  assert.throws(() => groupMedians([1, 2, 3], 2), /whole number of processes/);
  assert.throws(() => groupMedians([1, 2], 0), /runs per process/);
});

test("Mann-Whitney exact p-values for completely separated samples", () => {
  // 7 vs 7 with no overlap: only 2 of the C(14,7) = 3432 orderings are this extreme, either way round.
  assert.ok(Math.abs(mannWhitneyP([1, 2, 3, 4, 5, 6, 7], [8, 9, 10, 11, 12, 13, 14]) - 2 / 3432) < 1e-12);
  assert.ok(Math.abs(mannWhitneyP([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]) - 2 / 252) < 1e-12);
  assert.equal(mannWhitneyP([1, 3, 5, 7, 9], [2, 4, 6, 8, 10]) > 0.5, true);
});

test("comparing a benchmark with itself rarely claims a difference", () => {
  const next = mulberry32(42);
  const noise = () => Array.from({ length: 7 }, () => 100 + (next() - 0.5) * 10);
  let claims = 0;
  for (let i = 0; i < 300; i++) {
    if (compareSamples(noise(), noise(), { seed: i }).verdict !== "no clear difference") claims++;
  }
  assert.ok(claims / 300 <= 0.05, `${claims} of 300 identical comparisons claimed a difference`);
});

test("Mann-Whitney exact permutation p-values when samples contain ties", () => {
  // 5 vs 5 with one shared value (5): 2 of C(10,5) = 252 splits achieve U = 24.5, and 2 achieve U = 0.5 -> p = 4/252.
  assert.ok(Math.abs(mannWhitneyP([1, 2, 3, 4, 5], [5, 6, 7, 8, 9]) - 4 / 252) < 1e-12);
  // All values identical: every split gives the same U, so p = 1.
  assert.equal(mannWhitneyP([7, 7, 7, 7, 7], [7, 7, 7, 7, 7]), 1);
});

test("signed differences with zero or negative before-medians still get coherent signs and verdicts", () => {
  const fromZero = compareSamples([-0.2, -0.1, 0, 0.1, 0.2], [5.0, 5.1, 5.2, 5.3, 5.4], { seed: 1 });
  assert.equal(fromZero.beforeMedian, 0);
  assert.equal(fromZero.verdict, "slower");
  assert.equal(Number.isFinite(fromZero.relativeChange), false);

  const fromNegative = compareSamples([-0.5, -0.4, -0.5, -0.6, -0.5], [1.0, 1.1, 1.2, 1.0, 1.1], { seed: 1 });
  assert.equal(fromNegative.verdict, "slower");
  assert.ok(
    fromNegative.relativeChange > 0,
    `expected positive relativeChange, got ${fromNegative.relativeChange}`,
  );
});
