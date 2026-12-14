import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSchedule } from "./schedule.ts";

test("constant arrivals are evenly spaced and never depend on a seed", () => {
  const s = buildSchedule({ rate: 100, durationS: 2, arrival: "constant", seed: 1 });
  assert.equal(s.length, 200);
  assert.equal(s[0], 0);
  assert.ok(Math.abs((s[1] as number) - 10) < 1e-9);
  assert.ok(Math.abs((s[199] as number) - 1990) < 1e-6);
  assert.deepEqual(s, buildSchedule({ rate: 100, durationS: 2, arrival: "constant", seed: 999 }));
});

test("poisson arrivals are repeatable for a seed and differ across seeds", () => {
  const a = buildSchedule({ rate: 200, durationS: 5, arrival: "poisson", seed: 11 });
  const b = buildSchedule({ rate: 200, durationS: 5, arrival: "poisson", seed: 11 });
  const c = buildSchedule({ rate: 200, durationS: 5, arrival: "poisson", seed: 12 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test("poisson arrivals have the requested average rate and stay inside the run", () => {
  const s = buildSchedule({ rate: 1000, durationS: 10, arrival: "poisson", seed: 3 });
  assert.ok(Math.abs(s.length - 10_000) < 500, `got ${s.length} arrivals`);
  for (let i = 1; i < s.length; i++) {
    assert.ok((s[i] as number) >= (s[i - 1] as number), "offsets must not go backwards");
  }
  assert.ok((s.at(-1) as number) < 10_000);
  // Exponential gaps: about 37% of gaps are longer than the mean gap of 1 ms.
  let longGaps = 0;
  for (let i = 1; i < s.length; i++) if ((s[i] as number) - (s[i - 1] as number) > 1) longGaps++;
  assert.ok(Math.abs(longGaps / s.length - Math.exp(-1)) < 0.03, `long-gap share ${longGaps / s.length}`);
});

test("invalid settings are rejected", () => {
  assert.throws(() => buildSchedule({ rate: 0, durationS: 1, arrival: "constant", seed: 1 }), /rate/);
  assert.throws(() => buildSchedule({ rate: 10, durationS: 0, arrival: "constant", seed: 1 }), /duration/);
  assert.throws(
    () => buildSchedule({ rate: 10, durationS: 1, arrival: "bursty" as "constant", seed: 1 }),
    /arrival/,
  );
});
