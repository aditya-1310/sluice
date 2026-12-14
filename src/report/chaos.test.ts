import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../loadgen/result.ts";
import { summarize } from "../stats/summary.ts";
import { chaosTable } from "./chaos.ts";

function result(ok: number, failures: Partial<Result["outcomes"]>, totalP99Us: number): Result {
  const flat = summarize([1000]);
  const measured = ok + Object.values(failures).reduce((a, b) => a + (b ?? 0), 0);
  return {
    schemaVersion: 1,
    scenario: {
      name: "chaos-stream",
      url: "http://127.0.0.1:8080/v1/chat/completions",
      rate: 50,
      durationS: 65,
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
    wallS: 65,
    scheduled: 3250,
    measured,
    outcomes: { ok, ...failures },
    achievedRps: ok / 60,
    peakInFlight: 30,
    ttftUs: { ...flat, count: ok, p50Us: 52_000, p99Us: 60_000 },
    totalUs: { ...flat, count: ok, p50Us: 150_000, p99Us: totalP99Us },
    schedLagUs: flat,
    loopDelayMs: { p50: 0, p99: 1, max: 2 },
  };
}

test("one row per setting: success rate, latency, failures by kind, provider load", () => {
  const table = chaosTable("flaky primary", [
    {
      label: "off",
      result: result(2550, { http_5xx: 300, http_429: 150 }, 3_150_000),
      providerRequests: 3250,
    },
    {
      label: "retry + fallback",
      result: result(2990, { stream_truncated: 10 }, 1_160_000),
      providerRequests: 3770,
    },
  ]);
  const lines = table.trim().split("\n");
  assert.match(lines[0] as string, /flaky primary/);
  assert.match(table, /\| off \| 85\.00% \| 150\.00 \| 3150\.00 \| http_429 150, http_5xx 300 \| 1\.00 \|/);
  assert.match(
    table,
    /\| retry \+ fallback \| 99\.67% \| 150\.00 \| 1160\.00 \| stream_truncated 10 \| 1\.16 \|/,
  );
});

test("a setting with no successful request shows n/a for latency", () => {
  const table = chaosTable("dead", [
    { label: "off", result: result(0, { http_5xx: 3000 }, 0), providerRequests: 3250 },
  ]);
  assert.match(table, /\| off \| 0\.00% \| n\/a \| n\/a \| http_5xx 3000 \| 1\.00 \|/);
});

test("rows must come from the same scenario and commit", () => {
  const a = result(10, {}, 1);
  const b = { ...result(10, {}, 1), env: { ...a.env, commit: "fff0000" } };
  assert.throws(
    () =>
      chaosTable("x", [
        { label: "a", result: a, providerRequests: 10 },
        { label: "b", result: b, providerRequests: 10 },
      ]),
    /same commit/,
  );
  assert.throws(() => chaosTable("x", []), /at least one/);
});
