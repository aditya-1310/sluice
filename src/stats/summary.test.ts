import assert from "node:assert/strict";
import { test } from "node:test";
import { percentile, summarize } from "./summary.ts";

const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);

test("percentile uses the nearest-rank method", () => {
  assert.equal(percentile(oneToHundred, 1), 1);
  assert.equal(percentile(oneToHundred, 50), 50);
  assert.equal(percentile(oneToHundred, 99), 99);
  assert.equal(percentile(oneToHundred, 99.9), 100);
  assert.equal(percentile(oneToHundred, 100), 100);
});

test("percentile of a single sample is that sample", () => {
  assert.equal(percentile([7], 50), 7);
  assert.equal(percentile([7], 99.9), 7);
});

test("percentile rejects empty input and out-of-range p", () => {
  assert.throws(() => percentile([], 50), RangeError);
  assert.throws(() => percentile([1], 0), RangeError);
  assert.throws(() => percentile([1], 101), RangeError);
});

test("summarize sorts a copy and reports exact values", () => {
  const input = [30, 10, 20, 40];
  const s = summarize(input);
  assert.deepEqual(input, [30, 10, 20, 40], "input must not be reordered");
  assert.equal(s.count, 4);
  assert.equal(s.minUs, 10);
  assert.equal(s.maxUs, 40);
  assert.equal(s.meanUs, 25);
  assert.equal(s.p50Us, 20);
  assert.equal(s.p99Us, 40);
});

test("summarize of nothing is all zeros", () => {
  assert.deepEqual(summarize([]), {
    count: 0,
    minUs: 0,
    meanUs: 0,
    p50Us: 0,
    p90Us: 0,
    p95Us: 0,
    p99Us: 0,
    p999Us: 0,
    maxUs: 0,
  });
});
