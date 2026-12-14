import assert from "node:assert/strict";
import { test } from "node:test";
import { compareSamples, median } from "./compare.ts";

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

test("noise: the interval crosses zero, so no claim is made", () => {
  const before = [100, 104, 96, 101, 99, 103, 97];
  const after = [101, 98, 103, 97, 100, 99, 102];
  assert.equal(compareSamples(before, after, { seed: 1 }).verdict, "no clear difference");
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

test("a change smaller than the minimum that matters is not claimed, even if the interval excludes zero", () => {
  const before = [100.0, 100.1, 100.0, 100.1, 100.0, 100.1, 100.0];
  const after = [99.6, 99.7, 99.6, 99.7, 99.6, 99.7, 99.6];
  assert.equal(compareSamples(before, after, { seed: 1, minRelative: 0.01 }).verdict, "no clear difference");
});
