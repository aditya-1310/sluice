import assert from "node:assert/strict";
import { test } from "node:test";
import { validateScenario } from "./scenario.ts";

const minimal = { name: "s", url: "http://127.0.0.1:9000/v1/chat/completions", rate: 10, durationS: 5 };

test("a minimal scenario gets safe defaults", () => {
  assert.deepEqual(validateScenario(minimal), {
    ...minimal,
    warmupS: 0,
    arrival: "constant",
    seed: 1,
    stream: false,
    includeUsage: false,
    model: "mock-model",
    promptWords: 50,
    timeoutMs: 30_000,
    maxInFlight: 10_000,
    distinctPrompts: null,
  });
});

test("mistakes in a scenario file are reported by field name", () => {
  assert.throws(() => validateScenario({ ...minimal, rate: -1 }), /rate/);
  assert.throws(() => validateScenario({ ...minimal, url: "ftp://x" }), /url/);
  assert.throws(() => validateScenario({ ...minimal, warmupS: 5 }), /warmupS/);
  assert.throws(() => validateScenario({ ...minimal, arrival: "bursty" }), /arrival/);
  assert.throws(() => validateScenario({ ...minimal, ratee: 10 }), /ratee/);
  assert.throws(() => validateScenario({ url: minimal.url, rate: 1, durationS: 1 }), /name/);
});

test("distinctPrompts must be a whole number of at least 1", () => {
  assert.equal(validateScenario({ ...minimal, distinctPrompts: 100 }).distinctPrompts, 100);
  assert.throws(() => validateScenario({ ...minimal, distinctPrompts: 0 }), /distinctPrompts/);
  assert.throws(() => validateScenario({ ...minimal, distinctPrompts: 2.5 }), /distinctPrompts/);
});
