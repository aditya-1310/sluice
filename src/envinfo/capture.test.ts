import assert from "node:assert/strict";
import { test } from "node:test";
import { captureEnv } from "./capture.ts";

test("captures what is needed to reproduce a run", () => {
  const env = captureEnv();
  assert.equal(env.nodeVersion, process.version);
  assert.equal(env.platform, process.platform);
  assert.ok(env.cpuCount >= 1);
  assert.ok(env.cpusAllowed >= 1 && env.cpusAllowed <= env.cpuCount);
  assert.ok(env.memTotalMb > 100);
  assert.ok(env.cpuModel.length > 0);
  assert.match(env.commit, /^([0-9a-f]{40}|unknown)$/);
  assert.equal(typeof env.dirty, "boolean");
});
