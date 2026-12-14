import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type LedgerEntry, LedgerWriter } from "./ledger.ts";

const dir = mkdtempSync(join(tmpdir(), "sluice-ledger-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const entry = (requestId: string): LedgerEntry => ({
  time: "2026-01-01T00:00:00.000Z",
  key: "k",
  requestId,
  target: "openai",
  model: "m",
  status: 200,
  source: "provider",
  inputTokens: 10,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 5,
  attempts: 1,
  fallback: false,
});

const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean);

test("entries are written in batches, not one write per request", async () => {
  const path = join(dir, "batched.jsonl");
  const ledger = new LedgerWriter(path, 60_000);
  ledger.record(entry("a"));
  ledger.record(entry("b"));
  assert.deepEqual(lines(path), [], "nothing written before the flush");
  await ledger.flush();
  assert.deepEqual(
    lines(path).map((l) => JSON.parse(l).requestId),
    ["a", "b"],
  );
  ledger.record(entry("c"));
  await ledger.close();
  assert.equal(lines(path).length, 3, "close writes what is left and appends, never overwrites");
});

test("a timer flushes on its own", async () => {
  const path = join(dir, "timed.jsonl");
  const ledger = new LedgerWriter(path, 30);
  ledger.record(entry("a"));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(lines(path).length, 1);
  await ledger.close();
});

test("an existing ledger is appended to", async () => {
  const path = join(dir, "append.jsonl");
  for (const id of ["first", "second"]) {
    const ledger = new LedgerWriter(path, 60_000);
    ledger.record(entry(id));
    await ledger.close();
  }
  assert.deepEqual(
    lines(path).map((l) => JSON.parse(l).requestId),
    ["first", "second"],
  );
});

test("a ledger path that cannot be written stops the writer at once", () => {
  assert.throws(() => new LedgerWriter(join(dir, "no-such-dir", "ledger.jsonl")), /ENOENT/);
});

test("a failed write neither crashes the process nor loses the entries; they are written once it works again", async () => {
  const path = join(dir, "flaky.jsonl");
  const errors: unknown[] = [];
  const ledger = new LedgerWriter(path, 60_000, (error) => errors.push(error));
  rmSync(path);
  mkdirSync(path); // the ledger path is now a directory, so appending fails
  ledger.record(entry("kept"));
  await ledger.flush();
  assert.equal(errors.length, 1, "the failure is reported");
  rmSync(path, { recursive: true });
  ledger.record(entry("after"));
  await ledger.close();
  assert.deepEqual(
    lines(path).map((l) => JSON.parse(l).requestId),
    ["kept", "after"],
  );
});
