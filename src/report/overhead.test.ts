import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../loadgen/result.ts";
import { summarize } from "../stats/summary.ts";
import { overheadSamples, overheadTable } from "./overhead.ts";

function run(url: string, ttftP50Us: number, totalP99Us: number, overrides: Partial<Result> = {}): Result {
  const flat = summarize([1000]);
  return {
    schemaVersion: 1,
    scenario: {
      name: "aa-stream",
      url,
      rate: 200,
      durationS: 35,
      warmupS: 5,
      arrival: "constant",
      seed: 1,
      stream: true,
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
    ttftUs: { ...flat, count: 6000, p50Us: ttftP50Us, p99Us: ttftP50Us + 4000 },
    totalUs: { ...flat, count: 6000, p50Us: ttftP50Us + 95_000, p99Us: totalP99Us },
    schedLagUs: flat,
    loopDelayMs: { p50: 0, p99: 1, max: 2 },
    ...overrides,
  };
}

const direct = (ttft: number, p99: number, o: Partial<Result> = {}) =>
  run("http://127.0.0.1:9000/v1/chat/completions", ttft, p99, o);
const viaGateway = (ttft: number, p99: number, o: Partial<Result> = {}) =>
  run("http://127.0.0.1:8080/v1/chat/completions", ttft, p99, o);

test("overhead is the difference within each pair, summarised across pairs", () => {
  const table = overheadTable(
    [direct(51_000, 150_000), direct(52_000, 151_000), direct(50_000, 149_000)],
    [viaGateway(51_400, 151_500), viaGateway(52_900, 151_900), viaGateway(50_600, 151_000)],
  );
  // ttft p50 added per pair: 0.40, 0.90, 0.60 ms -> median 0.60, range 0.40 to 0.90
  assert.match(table, /\| ttft p50 \| 51\.00 \| 51\.40 \| 0\.60 \| 0\.40 \| 0\.90 \|/);
  // total p99 added per pair: 1.50, 0.90, 2.00 ms -> median 1.50
  assert.match(table, /\| total p99 \| 150\.00 \| 151\.50 \| 1\.50 \| 0\.90 \| 2\.00 \|/);
  assert.match(table, /3 pairs/);
});

test("pairs must be the same scenario apart from the target, from the same commit", () => {
  const d = direct(51_000, 150_000);
  const faster = viaGateway(51_400, 151_500);
  faster.scenario.rate = 400;
  assert.throws(() => overheadTable([d], [faster]), /same scenario/);
  assert.throws(
    () => overheadTable([d], [viaGateway(51_400, 151_500, { env: { ...d.env, commit: "fff0000" } })]),
    /same commit/,
  );
  assert.throws(() => overheadTable([d, d], [viaGateway(51_400, 151_500)]), /same number/);
  assert.throws(() => overheadTable([], []), /at least one/);
});

test("a pair with failed requests is refused, because failures would flatter the latency", () => {
  const broken = viaGateway(51_400, 151_500, { outcomes: { ok: 5900, http_5xx: 100 } });
  assert.throws(() => overheadTable([direct(51_000, 150_000)], [broken]), /failed requests/);
});

test("both runs of a pair aimed at the same target are refused", () => {
  // Two direct runs would show an overhead of about zero and look like a great result.
  assert.throws(
    () => overheadTable([direct(51_000, 150_000)], [direct(51_400, 151_500)]),
    /different targets/,
  );
});

test("runs that measured different amounts of work are refused", () => {
  const shorter = viaGateway(51_400, 151_500, { measured: 5000, outcomes: { ok: 5000 } });
  assert.throws(() => overheadTable([direct(51_000, 150_000)], [shorter]), /same number of requests/);
});

test("overhead samples: the added milliseconds of each pair, in run order, checked like the table", () => {
  const samples = overheadSamples(
    [direct(51_000, 150_000), direct(52_000, 151_000)],
    [viaGateway(51_400, 151_500), viaGateway(52_900, 151_900)],
  );
  assert.deepEqual(samples["ttft p50 added"], [0.4, 0.9]);
  assert.deepEqual(samples["total p99 added"], [1.5, 0.9]);
  assert.throws(() => overheadSamples([direct(1, 1)], [direct(1, 1)]), /different targets/);
});
