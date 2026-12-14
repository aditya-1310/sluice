import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { after, test } from "node:test";
import { runScenario } from "../loadgen/runner.ts";
import { validateScenario } from "../loadgen/scenario.ts";
import { validateProfile } from "../mockllm/profile.ts";
import { startMockServer } from "../mockllm/server.ts";
import { generateKey } from "./auth.ts";
import { validateConfig } from "./config.ts";
import { type Gateway, startGateway } from "./server.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
type Reply = (res: http.ServerResponse, seen: Seen) => void;

/** A stand-in provider that records exactly what reaches it and answers however the test says. */
async function upstream(reply: Reply): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const entry = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks),
    };
    seen.push(entry);
    reply(res, entry);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const PROVIDER_ENV = {
  OPENAI_API_KEY: "provider-openai-secret",
  ANTHROPIC_API_KEY: "provider-anthropic-secret",
};

interface Rig {
  gateway: Gateway;
  key: string;
  logs: string[];
}

async function gatewayFor(
  config: Record<string, unknown>,
  env: Record<string, string> = PROVIDER_ENV,
): Promise<Rig> {
  const { key, sha256 } = generateKey();
  const logs: string[] = [];
  const gateway = await startGateway(
    validateConfig({ listen: { port: 0 }, keys: [{ id: "tester", sha256 }], ...config }),
    { env, log: (line) => logs.push(line) },
  );
  cleanups.push(() => gateway.close());
  return { gateway, key, logs };
}

const json = (res: http.ServerResponse, body: unknown) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("request and response bodies pass through byte for byte", async () => {
  // Odd spacing, a duplicate key, 1.0 and an escaped character: a JSON parse-and-print would change all of them.
  const requestBytes = Buffer.from(
    '{ "model":"model-x",\n\t"messages" : [ {"role":"user","content":"café \\u00e9 1e3" } ],  "max_tokens":1.0,"a":1,"a":2 }\n',
  );
  const responseBytes = Buffer.from('{"id":"msg_1" ,  "content":[ ] ,"usage":{"input_tokens":1.0}}\n');
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_abc" });
    res.end(responseBytes);
  });
  const { gateway, key } = await gatewayFor({ upstreams: { anthropic: { baseUrl: provider.url } } });

  const res = await fetch(`${gateway.url}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: requestBytes,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("request-id"), "req_abc");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(responseBytes), "response bytes changed");
  assert.equal(provider.seen.length, 1);
  assert.ok(provider.seen[0]?.body.equals(requestBytes), "request bytes changed");
  assert.equal(provider.seen[0]?.headers["content-length"], String(requestBytes.length));
});

test("the provider key replaces the client's key, in the provider's own header", async () => {
  const openai = await upstream((res) => json(res, { ok: true }));
  const anthropic = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({
    upstreams: { openai: { baseUrl: openai.url }, anthropic: { baseUrl: anthropic.url } },
  });
  const post = (path: string, headers: Record<string, string>) =>
    fetch(`${gateway.url}${path}`, { method: "POST", headers, body: "{}" });

  assert.equal((await post("/v1/chat/completions", { authorization: `Bearer ${key}` })).status, 200);
  assert.equal(openai.seen[0]?.headers.authorization, "Bearer provider-openai-secret");
  assert.equal(openai.seen[0]?.headers["x-api-key"], undefined);

  assert.equal((await post("/v1/messages", { "x-api-key": key })).status, 200);
  assert.equal(anthropic.seen[0]?.headers["x-api-key"], "provider-anthropic-secret");
  assert.equal(anthropic.seen[0]?.headers.authorization, undefined);

  const everythingSent = JSON.stringify([openai.seen, anthropic.seen]);
  assert.ok(!everythingSent.includes(key), "the virtual key must never reach a provider");
});

test("no credential is sent when the provider key is not configured or not set", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const unconfigured = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
  });
  await fetch(`${unconfigured.gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${unconfigured.key}` },
    body: "{}",
  });
  const unset = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } }, {});
  await fetch(`${unset.gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${unset.key}` },
    body: "{}",
  });
  assert.equal(provider.seen.length, 2);
  for (const seen of provider.seen) {
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers["x-api-key"], undefined);
  }
});

test("only allowlisted request headers are forwarded", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({ upstreams: { anthropic: { baseUrl: provider.url } } });
  await fetch(`${gateway.url}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "some-beta-2026-01-01",
      "x-request-id": "1-42",
      "x-stainless-lang": "js",
      "idempotency-key": "idem-1",
      cookie: "session=secret",
      "x-forwarded-for": "10.0.0.1",
      "x-custom": "nope",
    },
    body: "{}",
  });
  const headers = provider.seen[0]?.headers ?? {};
  assert.equal(headers["anthropic-version"], "2023-06-01");
  assert.equal(headers["anthropic-beta"], "some-beta-2026-01-01");
  assert.equal(headers["x-request-id"], "1-42");
  assert.equal(headers["x-stainless-lang"], "js");
  assert.equal(headers["idempotency-key"], "idem-1");
  assert.equal(headers["content-type"], "application/json");
  for (const dropped of ["cookie", "x-forwarded-for", "x-custom", "sec-fetch-mode", "accept-language"]) {
    assert.equal(headers[dropped], undefined, `${dropped} must not be forwarded`);
  }
});

test("provider status, headers and error bodies come back unchanged", async () => {
  const errorBody = '{"error":{"message":"slow down","type":"rate_limit_error"}}';
  const provider = await upstream((res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "7",
      "x-ratelimit-remaining-requests": "0",
      "keep-alive": "timeout=77",
    });
    res.end(errorBody);
  });
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: "{}",
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  assert.equal(res.headers.get("x-ratelimit-remaining-requests"), "0");
  assert.notEqual(res.headers.get("keep-alive"), "timeout=77", "hop-by-hop headers belong to one connection");
  assert.equal(await res.text(), errorBody);
});

test("a stream is relayed piece by piece, byte for byte, whatever the chunk boundaries", async () => {
  const stream = Buffer.from('data: {"a":1}\n\ndata: café ☕ \u{1F600}\n\n: ping\n\ndata: [DONE]\n\n');
  // 7-byte slices cut through events, through "data:" and through multi-byte characters.
  const slices: Buffer[] = [];
  for (let i = 0; i < stream.length; i += 7) slices.push(stream.subarray(i, i + 7));
  let providerEndedAt = 0;
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    let i = 0;
    const timer = setInterval(() => {
      const slice = slices[i++];
      if (slice !== undefined) {
        res.write(slice);
        return;
      }
      clearInterval(timer);
      providerEndedAt = performance.now();
      res.end();
    }, 15);
  });
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });

  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: '{"stream":true}',
  });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const received: Buffer[] = [];
  let firstChunkAt = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    if (received.length === 0) firstChunkAt = performance.now();
    received.push(Buffer.from(chunk));
  }
  assert.ok(Buffer.concat(received).equals(stream), "stream bytes changed");
  assert.ok(received.length >= 4, `only ${received.length} chunks arrived: the stream was buffered`);
  assert.ok(
    firstChunkAt < providerEndedAt - 50,
    "the first chunk must arrive long before the provider finishes",
  );
});

test("a request without a valid key is refused before it reaches any provider", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway } = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url }, anthropic: { baseUrl: provider.url } },
  });
  const openai = await fetch(`${gateway.url}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(openai.status, 401);
  assert.deepEqual((await openai.json()) as unknown, {
    error: { message: "missing or invalid API key", type: "invalid_request_error", code: "invalid_api_key" },
  });
  const anthropic = await fetch(`${gateway.url}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": "sk-sluice-not-a-real-key" },
    body: "{}",
  });
  assert.equal(anthropic.status, 401);
  assert.deepEqual((await anthropic.json()) as unknown, {
    type: "error",
    error: { type: "authentication_error", message: "missing or invalid API key" },
  });
  assert.equal(provider.seen.length, 0);
});

test("routing: known paths only, query strings kept, base paths respected", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: `${provider.url}/prefix` } } });
  const auth = { authorization: `Bearer ${key}` };

  assert.equal((await fetch(`${gateway.url}/v1/models?limit=5`, { headers: auth })).status, 200);
  assert.equal(provider.seen[0]?.url, "/prefix/v1/models?limit=5");
  assert.equal(provider.seen[0]?.method, "GET");

  assert.equal((await fetch(`${gateway.url}/v1/unknown`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${gateway.url}/v1/chat/completions`, { headers: auth })).status, 405);
  assert.equal((await fetch(`${gateway.url}/healthz`)).status, 200, "health needs no key");
  assert.equal(provider.seen.length, 1, "only the routed request reached the provider");
});

test("a body over the limit gets a 413 and is not forwarded", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url } },
    maxBodyBytes: 1000,
  });
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ padding: "x".repeat(5000) }),
  });
  assert.equal(res.status, 413);
  assert.equal(provider.seen.length, 0);
});

test("a provider that cannot be reached gives a 502 from the gateway", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: "http://127.0.0.1:1" } } });
  void provider;
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: "{}",
  });
  assert.equal(res.status, 502);
  const body = (await res.json()) as { error: { type: string; code: string } };
  assert.equal(body.error.type, "upstream_error");
  assert.equal(body.error.code, "upstream_unreachable");
});

test("a provider that dies mid-stream breaks the client's stream instead of ending it cleanly", async () => {
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: partial\n\n");
    setTimeout(() => res.destroy(), 30);
  });
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: "{}",
  });
  assert.equal(res.status, 200);
  await assert.rejects(res.text(), "a truncated stream must not look complete");
});

test("when the client leaves mid-stream, the provider request is cancelled", async () => {
  let providerSawClose = false;
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(() => res.write("data: tick\n\n"), 20);
    res.on("close", () => {
      clearInterval(timer);
      providerSawClose = true;
    });
  });
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  const controller = new AbortController();
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: "{}",
    signal: controller.signal,
  });
  await (res.body as ReadableStream<Uint8Array>).getReader().read();
  controller.abort();
  await waitFor(() => providerSawClose);
});

test("the access log has one line per request and no secrets or bodies", async () => {
  const provider = await upstream((res) => json(res, { reply: "reply-text-marker" }));
  const { gateway, key, logs } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "x-request-id": "1-7" },
    body: '{"messages":"request-text-marker"}',
  });
  await fetch(`${gateway.url}/v1/chat/completions`, { method: "POST", body: "{}" });
  await waitFor(() => logs.length === 2);

  const first = JSON.parse(logs[0] as string);
  assert.equal(first.key, "tester");
  assert.equal(first.method, "POST");
  assert.equal(first.path, "/v1/chat/completions");
  assert.equal(first.status, 200);
  assert.equal(first.upstream, "openai");
  assert.equal(first.requestId, "1-7");
  assert.equal(typeof first.ms, "number");
  assert.equal(JSON.parse(logs[1] as string).status, 401);

  const everything = logs.join("\n");
  for (const secret of [key, "provider-openai-secret", "request-text-marker", "reply-text-marker"]) {
    assert.ok(!everything.includes(secret), `the log must not contain ${secret}`);
  }

  const quiet = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } }, accessLog: false });
  await fetch(`${quiet.gateway.url}/healthz`);
  await fetch(`${quiet.gateway.url}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(quiet.logs.length, 0);
});

test("a load run through the gateway gets the same scripted replies as a direct run", async () => {
  const mock = await startMockServer(
    validateProfile({
      seed: 3,
      ttftMs: { min: 5, max: 40 },
      tokenIntervalMs: { min: 0, max: 3 },
      outputTokens: { min: 1, max: 30 },
    }),
  );
  cleanups.push(() => mock.close());
  const { gateway, key } = await gatewayFor({
    upstreams: { openai: { baseUrl: mock.url, apiKeyEnv: null } },
  });
  const scenario = (url: string) =>
    validateScenario({
      name: "paired",
      url: `${url}/v1/chat/completions`,
      rate: 40,
      durationS: 1,
      stream: true,
      seed: 9,
    });

  const direct = await runScenario(scenario(mock.url));
  const directTotals = mock.ledger.totals();
  mock.reset();
  const viaGateway = await runScenario(scenario(gateway.url), { authorization: `Bearer ${key}` });

  assert.deepEqual(direct.outcomes, { ok: 40 });
  assert.deepEqual(viaGateway.outcomes, { ok: 40 });
  assert.deepEqual(mock.ledger.totals(), directTotals, "same request ids must get the same replies");
  assert.deepEqual(
    mock.ledger
      .entries()
      .map((e) => e.requestId)
      .sort(),
    Array.from({ length: 40 }, (_, i) => `9-${i}`).sort(),
  );
});

test("a request line that cannot be parsed gets a 400 and a log line, not a silent reset", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, logs } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  const { port } = new URL(gateway.url);
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(port), "127.0.0.1", () => {
      socket.write("GET // HTTP/1.1\r\nHost: gateway\r\nConnection: close\r\n\r\n");
    });
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
    });
    socket.on("end", () => resolve(received));
    socket.on("error", reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  await waitFor(() => logs.length === 1);
  assert.equal(JSON.parse(logs[0] as string).status, 400);
  assert.equal(provider.seen.length, 0);
});

test("the access log says who broke a reply: nobody, the provider, or the client", async () => {
  const fine = await upstream((res) => json(res, { ok: true }));
  const dying = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: partial\n\n");
    setTimeout(() => res.destroy(), 30);
  });
  const endless = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(() => res.write("data: tick\n\n"), 20);
    res.on("close", () => clearInterval(timer));
  });
  const post = (url: string, key: string, signal?: AbortSignal) =>
    fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: "{}",
      signal,
    });
  const lastLog = async (logs: string[]) => {
    await waitFor(() => logs.length === 1);
    return JSON.parse(logs[0] as string);
  };

  const ok = await gatewayFor({ upstreams: { openai: { baseUrl: fine.url } } });
  await (await post(ok.gateway.url, ok.key)).text();
  assert.deepEqual([(await lastLog(ok.logs)).status, (await lastLog(ok.logs)).error], [200, null]);

  const broken = await gatewayFor({ upstreams: { openai: { baseUrl: dying.url } } });
  await assert.rejects((await post(broken.gateway.url, broken.key)).text());
  assert.deepEqual(
    [(await lastLog(broken.logs)).status, (await lastLog(broken.logs)).error],
    [200, "upstream_broke"],
  );

  const left = await gatewayFor({ upstreams: { openai: { baseUrl: endless.url } } });
  const controller = new AbortController();
  const res = await post(left.gateway.url, left.key, controller.signal);
  await (res.body as ReadableStream<Uint8Array>).getReader().read();
  controller.abort();
  assert.deepEqual(
    [(await lastLog(left.logs)).status, (await lastLog(left.logs)).error],
    [200, "client_closed"],
  );
});

function uploadOf(totalBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(64 * 1024, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(120));
    },
  });
}

test("an upload with no declared length is cut off at the limit too", async () => {
  const provider = await upstream((res) => json(res, { ok: true }));
  const { gateway, key } = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url } },
    maxBodyBytes: 1000,
  });
  const send = (bytes: number) =>
    fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: uploadOf(bytes),
      duplex: "half",
    } as RequestInit);

  // A little over the limit: the client is told so.
  assert.equal((await send(3000)).status, 413);

  // Far over the limit: the gateway stops listening instead of reading it all.
  const startedAt = performance.now();
  const outcome = await send(64 * 1024 * 1024).then(
    (res) => res.status,
    () => "connection closed",
  );
  assert.ok(outcome === 413 || outcome === "connection closed", `got ${outcome}`);
  assert.ok(performance.now() - startedAt < 5000, "a 64 MiB upload must not be read to the end");
  assert.equal(provider.seen.length, 0);
});

test("headers the provider names in Connection are not passed back", async () => {
  const provider = await upstream((res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      connection: "x-internal-hop",
      "x-internal-hop": "for the next hop only",
      "x-end-to-end": "for the client",
    });
    res.end("{}");
  });
  const { gateway, key } = await gatewayFor({ upstreams: { openai: { baseUrl: provider.url } } });
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: "{}",
  });
  assert.equal(res.headers.get("x-internal-hop"), null);
  assert.equal(res.headers.get("x-end-to-end"), "for the client");
});

test("versioned OpenAI-compatible base URLs (such as Gemini /v1beta/openai or /openai/v1) do not double /v1", async () => {
  const provider = await upstream((res) => json(res, { data: [] }));
  const gemini = await gatewayFor({
    upstreams: { openai: { baseUrl: `${provider.url}/v1beta/openai` } },
  });
  const groqV1 = await gatewayFor({
    upstreams: { openai: { baseUrl: `${provider.url}/openai/v1` } },
  });

  await fetch(`${gemini.gateway.url}/v1/models`, {
    headers: { authorization: `Bearer ${gemini.key}` },
  });
  await fetch(`${groqV1.gateway.url}/v1/models`, {
    headers: { authorization: `Bearer ${groqV1.key}` },
  });
  assert.equal(provider.seen[0]?.url, "/v1beta/openai/models");
  assert.equal(provider.seen[1]?.url, "/openai/v1/models");
});
