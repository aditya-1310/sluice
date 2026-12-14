import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { validateProfile } from "../mockllm/profile.ts";
import { startMockServer } from "../mockllm/server.ts";
import { generateKey } from "./auth.ts";
import { validateConfig } from "./config.ts";
import type { LedgerEntry } from "./ledger.ts";
import { startGateway } from "./server.ts";
import { gatewayFor, json, onCleanup, type Rig, upstream } from "./test-helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "sluice-m4-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const ledgerPath = () => join(dir, `ledger-${++n}.jsonl`);
const readLedger = (path: string): LedgerEntry[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const fast = { firstByteTimeoutMs: 2000, backoffBaseMs: 1, breakerFailureThreshold: 0 };

/** A provider whose every answer is different, so a cached answer can be told from a fresh one. */
async function countingProvider() {
  return upstream((res, _seen, i) =>
    json(res, {
      choices: [{ message: { content: `answer ${i}` } }],
      usage: { prompt_tokens: 20, completion_tokens: 5 },
    }),
  );
}

async function embeddingsServer() {
  const mock = await startMockServer(validateProfile({}));
  onCleanup(() => mock.close());
  return mock.url;
}

const ask = (
  rig: Rig,
  messages: unknown,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  fetch(`${rig.gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${rig.key}`, ...headers },
    body: JSON.stringify({ model: "m", temperature: 0, messages, ...extra }),
  });
const user = (text: string) => [{ role: "user", content: text }];

test("an identical request is answered from the cache, byte for byte, without calling the provider", async () => {
  const provider = await countingProvider();
  const path = ledgerPath();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { exact: true },
    ledgerPath: path,
  });
  const first = await ask(rig, user("hello"));
  const firstBody = await first.text();
  assert.equal(first.headers.get("x-sluice-cache"), "miss");
  const second = await ask(rig, user("hello"));
  assert.equal(second.headers.get("x-sluice-cache"), "hit");
  assert.equal(await second.text(), firstBody);
  assert.equal(provider.seen.length, 1);
  await rig.gateway.close();
  const [, hit] = readLedger(path);
  assert.equal(hit?.source, "cache");
  assert.equal(hit?.cacheHit, "exact");
  assert.equal(hit?.attempts, 0);
  assert.equal(hit?.inputTokens, 20, "the tokens the hit saved are recorded");
});

test("the cache is never shared between client keys", async () => {
  const provider = await countingProvider();
  const alice = generateKey();
  const bob = generateKey();
  const gateway = await startGateway(
    validateConfig({
      listen: { port: 0 },
      keys: [
        { id: "alice", sha256: alice.sha256 },
        { id: "bob", sha256: bob.sha256 },
      ],
      upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
      resilience: fast,
      cache: { exact: true },
      accessLog: false,
    }),
    { env: {} },
  );
  onCleanup(() => gateway.close());
  const send = (key: string) =>
    fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "m", messages: user("hello") }),
    });
  await (await send(alice.key)).text();
  const asBob = await send(bob.key);
  assert.equal(asBob.headers.get("x-sluice-cache"), "miss");
  assert.match(await asBob.text(), /answer 1/);
  assert.equal((await send(alice.key)).headers.get("x-sluice-cache"), "hit");
  assert.equal(provider.seen.length, 2);
});

test("a client can opt out of the cache per request", async () => {
  const provider = await countingProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { exact: true },
  });
  await (await ask(rig, user("hello"))).text();
  const optedOut = await ask(rig, user("hello"), {}, { "x-sluice-cache": "off" });
  assert.equal(optedOut.headers.get("x-sluice-cache"), "off");
  assert.match(await optedOut.text(), /answer 1/);
  assert.equal(provider.seen.length, 2);
});

test("errors and broken replies are never stored", async () => {
  const flaky = await upstream((res, _seen, i) => {
    if (i === 0) {
      json(res, { error: {} }, 400);
      return;
    }
    if (i === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: partial\n\n");
      setTimeout(() => res.destroy(), 10);
      return;
    }
    json(res, { choices: [{ message: { content: `answer ${i}` } }] });
  });
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: flaky.url, apiKeyEnv: null } },
    resilience: { ...fast, maxAttempts: 1 },
    cache: { exact: true },
  });
  assert.equal((await ask(rig, user("q"))).status, 400);
  await assert.rejects(async () => (await ask(rig, user("q"))).text());
  assert.match(await (await ask(rig, user("q"))).text(), /answer 2/);
  assert.equal(flaky.seen.length, 3);
});

test("a cached stream is replayed as the same stream", async () => {
  const stream = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(stream);
  });
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { exact: true },
  });
  await (await ask(rig, user("s"), { stream: true })).text();
  const replay = await ask(rig, user("s"), { stream: true });
  assert.equal(replay.headers.get("content-type"), "text/event-stream");
  assert.equal(await replay.text(), stream);
  assert.equal(provider.seen.length, 1);
});

test("entries expire after the TTL", async () => {
  const provider = await countingProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { exact: true, ttlMs: 50 },
  });
  await (await ask(rig, user("hello"))).text();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await ask(rig, user("hello"))).headers.get("x-sluice-cache"), "miss");
  assert.equal(provider.seen.length, 2);
});

async function semanticRig(threshold = 0.95) {
  const provider = await countingProvider();
  const embeddings = await embeddingsServer();
  const path = ledgerPath();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { semantic: { embeddings: { baseUrl: embeddings, model: "embed", apiKeyEnv: null }, threshold } },
    ledgerPath: path,
  });
  return { provider, rig, path };
}

test("a question asked in nearly the same words is answered from the semantic cache", async () => {
  const { provider, rig, path } = await semanticRig();
  const first = await (await ask(rig, user("What is the capital of France?"))).text();
  const similar = await ask(rig, user("what is the capital of france"));
  assert.equal(similar.headers.get("x-sluice-cache"), "semantic-hit");
  assert.equal(await similar.text(), first);
  assert.equal(provider.seen.length, 1);
  await rig.gateway.close();
  assert.equal(readLedger(path)[1]?.cacheHit, "semantic");
});

test("a different question, model, setting or system prompt is not a semantic hit", async () => {
  const { provider, rig } = await semanticRig();
  await (await ask(rig, user("What is the capital of France?"))).text();
  await (await ask(rig, user("How do I bake sourdough bread at home?"))).text();
  await (await ask(rig, user("What is the capital of France?"), { model: "other" })).text();
  await (await ask(rig, user("What is the capital of France?"), { temperature: 1 })).text();
  await (
    await ask(rig, [
      { role: "system", content: "Answer in French." },
      ...user("What is the capital of France?"),
    ])
  ).text();
  assert.equal(provider.seen.length, 5);
});

test("if the embeddings endpoint is down the request is still answered", async () => {
  const provider = await countingProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    cache: { semantic: { embeddings: { baseUrl: "http://127.0.0.1:1", model: "embed", apiKeyEnv: null } } },
  });
  const res = await ask(rig, user("hello"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-sluice-cache"), "miss");
});

test("without a cache configured, replies carry no cache header and nothing is stored", async () => {
  const provider = await countingProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
  });
  const res = await ask(rig, user("hello"));
  assert.equal(res.headers.get("x-sluice-cache"), null);
  await res.text();
  await (await ask(rig, user("hello"))).text();
  assert.equal(provider.seen.length, 2);
});
