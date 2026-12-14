import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../loadgen/result.ts";
import { summarize } from "../stats/summary.ts";
import { type AutocannonResult, crossCheck } from "./crosscheck.ts";

function ours(p50Us: number, p90Us: number, overrides: Partial<Result> = {}): Result {
  const flat = summarize([1000]);
  return {
    schemaVersion: 1,
    scenario: {
      name: "aa-nonstream",
      url: "http://127.0.0.1:9000/v1/chat/completions",
      rate: 200,
      durationS: 35,
      warmupS: 5,
      arrival: "constant",
      seed: 1,
      stream: false,
      includeUsage: false,
      model: "mock-model",
      promptWords: 50,
      timeoutMs: 30_000,
      maxInFlight: 10_000,
    },
    env: {
      nodeVersion: "v24.0.0",
      v8Version: "0",
      platform: "linux",
      arch: "x64",
      kernel: "0",
      cpuModel: "test cpu",
      cpuCount: 16,
      cpusAllowed: 1,
      memTotalMb: 8000,
      commit: "abc1234",
      dirty: false,
    },
    startedAt: "2026-01-01T00:00:00.000Z",
    wallS: 35,
    scheduled: 7000,
    measured: 6000,
    outcomes: { ok: 6000 },
    achievedRps: 200,
    peakInFlight: 30,
    ttftUs: flat,
    totalUs: { ...flat, count: 6000, p50Us, p90Us, p99Us: p90Us + 4_000 },
    schedLagUs: flat,
    loopDelayMs: { p50: 0, p99: 1, max: 2 },
    ...overrides,
  };
}

function theirs(p50: number, p90: number, overrides: Partial<AutocannonResult> = {}): AutocannonResult {
  return {
    latency: { p50, p90, p99: p90 + 9, totalCount: 6000 },
    requests: { total: 6000 },
    "2xx": 6000,
    non2xx: 0,
    errors: 0,
    timeouts: 0,
    ...overrides,
  };
}

test("the tools agree when the median and the 90th percentile are inside the tolerance", () => {
  const check = crossCheck(ours(146_400, 149_800), theirs(146, 151));
  assert.equal(check.pass, true);
  assert.match(check.table, /\| total p50 \| 146\.40 \| 146 \| 0\.40 \| 2 \| agree \|/);
  assert.match(check.table, /\| total p90 \| 149\.80 \| 151 \| -1\.20 \| 5 \| agree \|/);
});

test("the 99th percentile is shown but not judged", () => {
  // With a few hundred one-at-a-time samples, p99 is the third or fourth slowest request.
  const check = crossCheck(ours(146_400, 149_800), theirs(146, 151));
  assert.equal(check.pass, true, "a p99 gap of 6.2 ms must not fail the check");
  assert.match(check.table, /\| total p99 \| 153\.80 \| 160 \| -6\.20 \| - \| not judged \|/);
});

test("the tools disagree when either judged percentile is outside the tolerance", () => {
  const median = crossCheck(ours(150_100, 149_800), theirs(146, 151));
  assert.equal(median.pass, false);
  assert.match(median.table, /\| total p50 \| 150\.10 \| 146 \| 4\.10 \| 2 \| DISAGREE \|/);
  assert.equal(crossCheck(ours(146_400, 158_000), theirs(146, 151)).pass, false);
});

test("a custom tolerance is honoured", () => {
  assert.equal(crossCheck(ours(150_100, 149_800), theirs(146, 151), { p50Ms: 5, p90Ms: 5 }).pass, true);
});

test("a comparison is refused unless both runs were clean and comparable", () => {
  assert.throws(
    () => crossCheck(ours(146_000, 150_000, { outcomes: { ok: 5990, timeout: 10 } }), theirs(146, 151)),
    /failed requests/,
  );
  assert.throws(() => crossCheck(ours(146_000, 150_000), theirs(146, 151, { non2xx: 3 })), /failed requests/);
  assert.throws(() => crossCheck(ours(146_000, 150_000), theirs(146, 151, { errors: 1 })), /failed requests/);
  const streaming = ours(146_000, 150_000);
  streaming.scenario.stream = true;
  assert.throws(() => crossCheck(streaming, theirs(146, 151)), /non-streaming/);
});

test("back-filled autocannon latencies are refused", () => {
  // With a rate set and coordinated-omission correction on, autocannon adds synthetic samples.
  const backfilled = theirs(83, 149, { latency: { p50: 83, p90: 149, p99: 186, totalCount: 49_446 } });
  assert.throws(() => crossCheck(ours(146_000, 150_000), backfilled), /synthetic/);
});

test("a comparison with too few samples is refused instead of passing on nothing", () => {
  const empty = ours(0, 0, { measured: 0, outcomes: {} });
  assert.throws(() => crossCheck(empty, theirs(0, 0, { requests: { total: 0 } })), /at least 30/);
  assert.throws(
    () => crossCheck(ours(146_000, 150_000), theirs(146, 151, { requests: { total: 12 } })),
    /at least 30/,
  );
});
