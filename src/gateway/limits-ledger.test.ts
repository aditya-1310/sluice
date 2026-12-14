import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { runScenario } from "../loadgen/runner.ts";
import { validateScenario } from "../loadgen/scenario.ts";
import { validateProfile } from "../mockllm/profile.ts";
import { startMockServer } from "../mockllm/server.ts";
import type { LedgerEntry } from "./ledger.ts";
import { gatewayFor, json, onCleanup, upstream } from "./test-helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "sluice-m3-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let ledgerCount = 0;
const newLedgerPath = () => join(dir, `ledger-${++ledgerCount}.jsonl`);
const readLedger = (path: string): LedgerEntry[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const fast = { firstByteTimeoutMs: 2000, backoffBaseMs: 1, breakerFailureThreshold: 0 };
const withUsage = (prompt: number, completion: number) =>
  upstream((res) =>
    json(res, {
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    }),
  );

test("requests per minute: over the limit gets a 429 before any provider is called", async () => {
  const provider = await withUsage(1, 1);
  const rig = await gatewayFor(
    { upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } }, resilience: fast },
    {},
    { rpm: 2 },
  );
  assert.equal((await rig.post()).status, 200);
  assert.equal((await rig.post()).status, 200);
  const limited = await rig.post();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  const body = (await limited.json()) as { error: { code: string } };
  assert.equal(body.error.code, "rate_limit_exceeded");
  assert.equal(provider.seen.length, 2);
});

test("the 429 uses the shape of the API it was asked on", async () => {
  const provider = await withUsage(1, 1);
  const rig = await gatewayFor(
    { upstreams: { anthropic: { baseUrl: provider.url, apiKeyEnv: null } }, resilience: fast },
    {},
    { rpm: 1 },
  );
  await rig.post("/v1/messages");
  const limited = await rig.post("/v1/messages");
  assert.equal(limited.status, 429);
  assert.deepEqual(((await limited.json()) as { error: { type: string } }).error.type, "rate_limit_error");
});

test("tokens per minute: the estimate is given back once the real usage is known", async () => {
  const provider = await withUsage(10, 2);
  const rig = await gatewayFor(
    { upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } }, resilience: fast },
    {},
    { tpm: 100 },
  );
  const bigAsk = JSON.stringify({ model: "m", max_tokens: 200, messages: [{ role: "user", content: "hi" }] });
  assert.equal((await rig.post("/v1/chat/completions", { body: bigAsk })).status, 200);
  assert.equal(
    (await rig.post("/v1/chat/completions", { body: bigAsk })).status,
    200,
    "only 12 tokens were really used",
  );
});

test("tokens per minute: without reported usage the estimate stands", async () => {
  const provider = await upstream((res) => json(res, { choices: [{ message: { content: "ok" } }] }));
  const rig = await gatewayFor(
    { upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } }, resilience: fast },
    {},
    { tpm: 100 },
  );
  const bigAsk = JSON.stringify({ model: "m", max_tokens: 200 });
  assert.equal((await rig.post("/v1/chat/completions", { body: bigAsk })).status, 200);
  const second = await rig.post("/v1/chat/completions", { body: bigAsk });
  assert.equal(second.status, 429);
  assert.equal(provider.seen.length, 1);
});

test("the ledger records each forwarded request, where its numbers came from, and failovers", async () => {
  const ledgerPath = newLedgerPath();
  const good = await withUsage(10, 4);
  const failing = await upstream((res) => json(res, { error: {} }, 503));
  const noUsageStream = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
  });
  const rig = await gatewayFor({
    upstreams: {
      openai: [
        { name: "failing", baseUrl: failing.url, apiKeyEnv: null },
        { name: "good", baseUrl: good.url, apiKeyEnv: null },
      ],
      anthropic: { name: "streamer", baseUrl: noUsageStream.url, apiKeyEnv: null },
    },
    resilience: fast,
    ledgerPath,
  });
  await (await rig.post("/v1/chat/completions", { body: '{"model":"m-1","max_tokens":50}' })).text();
  await (await rig.post("/v1/messages", { body: '{"model":"m-2","stream":true}' })).text();
  await (await fetch(`${rig.gateway.url}/v1/chat/completions`, { method: "POST", body: "{}" })).text();
  await rig.gateway.close();

  const [first, second, ...rest] = readLedger(ledgerPath);
  assert.equal(rest.length, 0, "the unauthenticated request was never forwarded, so it is not in the ledger");
  assert.deepEqual(
    { ...first, time: "t" },
    {
      time: "t",
      key: "tester",
      requestId: null,
      target: "good",
      model: "m-1",
      status: 200,
      source: "provider",
      inputTokens: 10,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 4,
      attempts: 2,
      fallback: true,
    },
  );
  assert.equal(second?.source, "estimate");
  assert.equal(second?.model, "m-2");
  assert.equal(second?.target, "streamer");
  assert.ok((second?.inputTokens ?? 0) > 0, "the estimate is recorded");
});

test("a request that got no answer is recorded with no tokens", async () => {
  const ledgerPath = newLedgerPath();
  const failing = await upstream((res) => json(res, { error: {} }, 500));
  const rig = await gatewayFor({
    upstreams: { openai: { name: "failing", baseUrl: failing.url, apiKeyEnv: null } },
    resilience: { ...fast, maxAttempts: 2 },
    ledgerPath,
  });
  assert.equal((await rig.post()).status, 500);
  await rig.gateway.close();
  const [entry] = readLedger(ledgerPath);
  assert.equal(entry?.source, "none");
  assert.equal(entry?.status, 500);
  assert.equal(entry?.attempts, 2);
  assert.equal((entry?.inputTokens ?? 0) + (entry?.outputTokens ?? 0), 0);
});

test("billing check: under injected faults the ledger matches what the provider counted", async () => {
  const ledgerPath = newLedgerPath();
  const mock = await startMockServer(
    validateProfile({
      seed: 21,
      ttftMs: { min: 2, max: 10 },
      tokenIntervalMs: { min: 0, max: 1 },
      outputTokens: { min: 1, max: 40 },
      errorRate: 0.1,
      rateLimitRate: 0.05,
      hangRate: 0.05,
      hangMs: 30,
    }),
  );
  onCleanup(() => mock.close());
  const rig = await gatewayFor({
    upstreams: { openai: { name: "mock", baseUrl: mock.url, apiKeyEnv: null } },
    resilience: { ...fast, idleTimeoutMs: 2000 },
    ledgerPath,
  });
  const auth = { authorization: `Bearer ${rig.key}` };
  const scenario = (stream: boolean, seed: number) =>
    validateScenario({
      name: "billing",
      url: `${rig.gateway.url}/v1/chat/completions`,
      rate: 100,
      durationS: 1.5,
      stream,
      includeUsage: stream,
      seed,
      promptWords: 12,
    });
  const streamed = await runScenario(scenario(true, 1), auth);
  const whole = await runScenario(scenario(false, 2), auth);
  assert.ok(
    (streamed.outcomes.ok ?? 0) > 100 && (whole.outcomes.ok ?? 0) > 100,
    "enough requests got through",
  );
  await rig.gateway.close();

  const fromProvider = readLedger(ledgerPath).filter((e) => e.source === "provider");
  const completed = mock.ledger.entries().filter((e) => e.status === 200 && !e.truncated);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  assert.equal(fromProvider.length, completed.length, "same number of billed requests");
  assert.equal(sum(fromProvider.map((e) => e.inputTokens)), sum(completed.map((e) => e.promptTokens)));
  assert.equal(sum(fromProvider.map((e) => e.outputTokens)), sum(completed.map((e) => e.completionTokens)));
  assert.ok(
    mock.ledger.entries().some((e) => e.status !== 200),
    "faults really were injected",
  );
});

test("replies are fetched uncompressed so their usage can be read", async () => {
  const ledgerPath = newLedgerPath();
  const provider = await withUsage(10, 4);
  const rig = await gatewayFor({
    upstreams: { openai: { name: "p", baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    ledgerPath,
  });
  const res = await fetch(`${rig.gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${rig.key}`, "accept-encoding": "gzip, br" },
    body: "{}",
  });
  await res.text();
  await rig.gateway.close();
  assert.equal(
    provider.seen[0]?.headers["accept-encoding"],
    undefined,
    "the client's encoding wish is not passed on",
  );
  assert.equal(readLedger(ledgerPath)[0]?.source, "provider");
});

test("a provider that compresses anyway is recorded as an estimate, not misread", async () => {
  const ledgerPath = newLedgerPath();
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(gzipSync(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 4 } })));
  });
  const rig = await gatewayFor({
    upstreams: { openai: { name: "p", baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    ledgerPath,
  });
  await (await rig.post()).arrayBuffer();
  await rig.gateway.close();
  assert.equal(readLedger(ledgerPath)[0]?.source, "estimate");
});
