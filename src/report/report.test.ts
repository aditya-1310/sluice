import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../loadgen/result.ts";
import { summarize } from "../stats/summary.ts";
import { noiseTable, spread, summaryTable } from "./report.ts";

function fakeResult(name: string, totalP50Us: number, totalP99Us: number): Result {
  const flat = summarize([1000]);
  return {
    schemaVersion: 1,
    scenario: {
      name,
      url: "http://127.0.0.1:9000/v1/chat/completions",
      rate: 100,
      durationS: 10,
      warmupS: 0,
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
      cpuCount: 8,
      cpusAllowed: 1,
      memTotalMb: 8000,
      commit: "abc1234",
      dirty: false,
    },
    startedAt: "2026-01-01T00:00:00.000Z",
    wallS: 10,
    scheduled: 1000,
    measured: 1000,
    outcomes: { ok: 990, http_5xx: 10 },
    achievedRps: 99,
    peakInFlight: 4,
    ttftUs: { ...flat, p50Us: totalP50Us / 2, p99Us: totalP99Us / 2 },
    totalUs: { ...flat, p50Us: totalP50Us, p99Us: totalP99Us },
    schedLagUs: flat,
    loopDelayMs: { p50: 1, p99: 2, max: 3 },
  };
}

test("spread reports median, range and relative spread", () => {
  assert.deepEqual(spread([100, 110, 90]), { median: 100, min: 90, max: 110, spreadPct: 20 });
  assert.deepEqual(spread([4, 2]), { median: 3, min: 2, max: 4, spreadPct: (2 / 3) * 100 });
  assert.throws(() => spread([]), RangeError);
});

test("summary table has one row per result with times in milliseconds", () => {
  const table = summaryTable([fakeResult("direct", 20_000, 35_500), fakeResult("gateway", 21_000, 40_000)]);
  const lines = table.trim().split("\n");
  assert.equal(lines.length, 4, "header, divider and two rows");
  assert.match(lines[2] as string, /^\| direct \|/);
  assert.match(lines[2] as string, /\| 20\.00 \| 35\.50 \|/);
  assert.match(lines[2] as string, /1\.00%/, "error rate is failed over measured");
});

test("noise table refuses to mix different scenarios", () => {
  const a = fakeResult("aa", 20_000, 30_000);
  const b = { ...fakeResult("aa", 22_000, 33_000), scenario: { ...a.scenario, rate: 200 } };
  assert.throws(() => noiseTable([a, b]), /same scenario/);
});

test("noise table shows the run-to-run spread of each metric", () => {
  const runs = [
    fakeResult("aa", 20_000, 30_000),
    fakeResult("aa", 22_000, 36_000),
    fakeResult("aa", 18_000, 33_000),
  ];
  const table = noiseTable(runs);
  assert.match(table, /3 runs/);
  assert.match(table, /\| total p50 \| 20\.00 \| 18\.00 \| 22\.00 \| 20\.0% \|/);
  assert.match(table, /\| total p99 \| 33\.00 \| 30\.00 \| 36\.00 \| 18\.2% \|/);
});

test("a run with no successful requests shows n/a, never a zero latency", () => {
  const down = {
    ...fakeResult("down", 0, 0),
    outcomes: { http_5xx: 1000 },
    ttftUs: summarize([]),
    totalUs: summarize([]),
  };
  const row = summaryTable([down]).trim().split("\n")[2] as string;
  assert.match(row, /100\.00%/);
  assert.match(row, /\| n\/a \| n\/a \| n\/a \| n\/a \|/);
  assert.throws(() => noiseTable([down]), /no successful/);
});

test("noise table refuses runs from different commits", () => {
  const a = fakeResult("aa", 20_000, 30_000);
  const b = { ...a, env: { ...a.env, commit: "def5678" } };
  assert.throws(() => noiseTable([a, b]), /same commit/);
});
