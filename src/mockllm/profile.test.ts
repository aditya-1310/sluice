import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultProfile, type Profile, scriptFor, validateProfile } from "./profile.ts";

const wide: Profile = {
  ...defaultProfile,
  seed: 42,
  ttftMs: { min: 50, max: 500 },
  tokenIntervalMs: { min: 1, max: 20 },
  outputTokens: { min: 5, max: 200 },
};

const ids = (n: number) => Array.from({ length: n }, (_, i) => `req-${i}`);

test("the same profile and request id always give the same script", () => {
  for (const id of ids(50)) {
    assert.deepEqual(scriptFor(wide, id), scriptFor(wide, id));
  }
});

test("scripts vary across request ids and stay inside the configured ranges", () => {
  const scripts = ids(300).map((id) => scriptFor(wide, id));
  assert.ok(new Set(scripts.map((s) => s.ttftMs)).size > 50, "ttft should vary");
  for (const s of scripts) {
    assert.ok(s.ttftMs >= 50 && s.ttftMs <= 500);
    assert.ok(s.tokenIntervalMs >= 1 && s.tokenIntervalMs <= 20);
    assert.ok(s.outputTokens >= 5 && s.outputTokens <= 200);
    assert.ok(Number.isInteger(s.ttftMs) && Number.isInteger(s.outputTokens));
    assert.equal(s.fault, "none");
  }
});

test("a different seed gives a different set of scripts", () => {
  const a = ids(50).map((id) => scriptFor(wide, id).ttftMs);
  const b = ids(50).map((id) => scriptFor({ ...wide, seed: 43 }, id).ttftMs);
  assert.notDeepEqual(a, b);
});

test("fault rates of 1 always inject that fault", () => {
  for (const id of ids(20)) {
    assert.equal(scriptFor({ ...wide, errorRate: 1 }, id).fault, "error");
    assert.equal(scriptFor({ ...wide, rateLimitRate: 1 }, id).fault, "rate_limit");
    assert.equal(scriptFor({ ...wide, hangRate: 1 }, id).fault, "hang");
    assert.equal(scriptFor({ ...wide, spikeRate: 1 }, id).fault, "spike");
  }
});

test("a fault rate of 0.3 injects the fault in roughly 30% of requests", () => {
  const n = 5000;
  const errors = ids(n).filter((id) => scriptFor({ ...wide, errorRate: 0.3 }, id).fault === "error").length;
  assert.ok(Math.abs(errors / n - 0.3) < 0.03, `got ${errors / n}`);
});

test("a hang stops before the last token", () => {
  for (const id of ids(200)) {
    const s = scriptFor({ ...wide, hangRate: 1 }, id);
    assert.ok(
      s.hangAfter >= 0 && s.hangAfter < s.outputTokens,
      `hangAfter ${s.hangAfter} of ${s.outputTokens}`,
    );
  }
});

test("validateProfile fills in defaults for missing fields", () => {
  const p = validateProfile({ seed: 9, ttftMs: { min: 10, max: 10 } });
  assert.equal(p.seed, 9);
  assert.deepEqual(p.ttftMs, { min: 10, max: 10 });
  assert.deepEqual(p.outputTokens, defaultProfile.outputTokens);
  assert.equal(p.errorRate, 0);
});

test("validateProfile rejects impossible settings", () => {
  assert.throws(() => validateProfile({ ttftMs: { min: 20, max: 10 } }), /ttftMs/);
  assert.throws(() => validateProfile({ outputTokens: { min: 0, max: 5 } }), /outputTokens/);
  assert.throws(() => validateProfile({ errorRate: -0.1 }), /errorRate/);
  assert.throws(() => validateProfile({ errorRate: 0.6, hangRate: 0.6 }), /sum/);
  assert.throws(() => validateProfile({ nonsense: 1 }), /nonsense/);
  assert.throws(() => validateProfile("fast"), /object/);
});
