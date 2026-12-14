import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateThresholds } from "./cache-eval.ts";

// Similarities a cache would compute for six labelled pairs.
const pairs = [
  { similarity: 0.99, duplicate: true },
  { similarity: 0.97, duplicate: true },
  { similarity: 0.96, duplicate: false },
  { similarity: 0.9, duplicate: true },
  { similarity: 0.85, duplicate: false },
  { similarity: 0.5, duplicate: false },
];

test("for each threshold: how many pairs would hit, how many of those hits are wrong, how many duplicates are missed", () => {
  const rows = evaluateThresholds(pairs, [0.95, 0.8]);
  assert.deepEqual(rows[0], {
    threshold: 0.95,
    hits: 3,
    hitRate: 3 / 6,
    falseHits: 1,
    falseHitRate: 1 / 3,
    missedDuplicates: 1,
  });
  assert.deepEqual(rows[1], {
    threshold: 0.8,
    hits: 5,
    hitRate: 5 / 6,
    falseHits: 2,
    falseHitRate: 2 / 5,
    missedDuplicates: 0,
  });
});

test("a threshold nothing reaches has no hits and a false-hit rate of zero, not NaN", () => {
  assert.deepEqual(evaluateThresholds(pairs, [0.999])[0], {
    threshold: 0.999,
    hits: 0,
    hitRate: 0,
    falseHits: 0,
    falseHitRate: 0,
    missedDuplicates: 3,
  });
});

test("no pairs is an error, not an empty success", () => {
  assert.throws(() => evaluateThresholds([], [0.9]), /no pairs/);
});
