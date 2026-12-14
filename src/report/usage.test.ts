import assert from "node:assert/strict";
import { test } from "node:test";
import type { LedgerEntry } from "../gateway/ledger.ts";
import { usageTable } from "./usage.ts";

function entry(over: Partial<LedgerEntry>): LedgerEntry {
  return {
    time: "2026-01-01T00:00:00.000Z",
    key: "team-a",
    requestId: null,
    target: "openai",
    model: "small",
    status: 200,
    source: "provider",
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    attempts: 1,
    fallback: false,
    ...over,
  };
}

const prices = {
  small: { input: 0.1, output: 0.4, cachedInput: 0.025, cacheWrite: 0.125 },
  big: { input: 3, output: 15 },
};

test("costs are exact: a million tiny requests add up with no rounding drift", () => {
  const entries = Array.from({ length: 1_000_000 }, () => entry({ inputTokens: 3, outputTokens: 1 }));
  const table = usageTable(entries, prices);
  // 3,000,000 input tokens at $0.10/M = $0.30; 1,000,000 output tokens at $0.40/M = $0.40.
  assert.match(table, /\| team-a \| 1000000 \| 3000000 \| 0 \| 0 \| 1000000 \| 0\.700000 \|/);
});

test("cache reads and writes are priced separately, defaulting to the input price", () => {
  const table = usageTable(
    [
      entry({
        model: "small",
        inputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      }),
      entry({ key: "team-b", model: "big", inputTokens: 1_000_000, cachedInputTokens: 1_000_000 }),
    ],
    prices,
  );
  assert.match(table, /\| team-a \| 1 \| 1000000 \| 1000000 \| 1000000 \| 0 \| 0\.250000 \|/);
  assert.match(table, /\| team-b \| 1 \| 1000000 \| 1000000 \| 0 \| 0 \| 6\.000000 \|/);
});

test("estimates and unpriced models are counted but called out, never mixed in silently", () => {
  const table = usageTable(
    [
      entry({ inputTokens: 100, outputTokens: 100 }),
      entry({ source: "estimate", inputTokens: 1000, outputTokens: 1000 }),
      entry({ model: "mystery", inputTokens: 5, outputTokens: 5 }),
      entry({ model: null, inputTokens: 5, outputTokens: 5 }),
      entry({ source: "none", status: 503 }),
      entry({ fallback: true, inputTokens: 10 }),
    ],
    prices,
  );
  assert.match(table, /6 requests/);
  assert.match(table, /1 with estimated token counts/);
  assert.match(table, /2 with no price/);
  assert.match(table, /1 ended at a different provider than the one tried first/);
});

test("a model name that matches a built-in object property is just an unpriced model", () => {
  const table = usageTable(
    [entry({ model: "constructor", inputTokens: 5 }), entry({ model: "toString", inputTokens: 5 })],
    prices,
  );
  assert.match(table, /2 with no price/);
});

test("cache hits are counted as savings, apart from what was billed", () => {
  const table = usageTable(
    [
      entry({ inputTokens: 1_000_000 }),
      entry({ source: "cache", cacheHit: "exact", inputTokens: 1_000_000 }),
    ],
    prices,
  );
  assert.match(table, /\| team-a \| 1 \| 1000000 \| 0 \| 0 \| 0 \| 0\.100000 \|/);
  assert.match(table, /1 answered from the gateway's cache.*would have cost \$0\.100000/);
});
