import assert from "node:assert/strict";
import { test } from "node:test";
import { retryAfterMs } from "./forward.ts";
import { deadAddress, gatewayFor, json, upstream, waitFor } from "./test-helpers.ts";

/** Fast settings so the tests do not wait on real-world defaults. */
const fast = {
  connectTimeoutMs: 500,
  firstByteTimeoutMs: 300,
  idleTimeoutMs: 300,
  backoffBaseMs: 1,
  breakerFailureThreshold: 0,
};
const openai = (...targets: { name: string; baseUrl: string }[]) =>
  targets.map((t) => ({ ...t, apiKeyEnv: null }));

const failing = (status: number, headers: Record<string, string> = {}) =>
  upstream((res) => json(res, { error: { message: `fake ${status}` } }, status, headers));
const healthy = (tag = "ok") => upstream((res) => json(res, { choices: [{ message: { content: tag } }] }));

test("a 503 from the first provider falls back to the second", async () => {
  const a = await failing(503);
  const b = await healthy("from-b");
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
    resilience: fast,
  });
  const res = await rig.post();
  assert.equal(res.status, 200);
  assert.match(await res.text(), /from-b/);
  assert.equal(a.seen.length, 1);
  assert.equal(b.seen.length, 1);
  assert.ok(b.seen[0]?.body.equals(Buffer.from("{}")), "the retry carries the same bytes");
  await waitFor(() => rig.logs.length === 1);
  const line = rig.logLines()[0];
  assert.equal(line?.attempts, 2);
  assert.equal(line?.target, "b");
});

test("with one provider, a failed attempt is tried again after a short wait", async () => {
  const flaky = await upstream((res, _seen, i) => (i === 0 ? json(res, {}, 502) : json(res, { ok: true })));
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "only", baseUrl: flaky.url }) },
    resilience: fast,
  });
  assert.equal((await rig.post()).status, 200);
  assert.equal(flaky.seen.length, 2);
});

test("when every attempt fails, the last provider response is relayed unchanged", async () => {
  const errorBody = { error: { message: "fake 503", type: "server_error" } };
  const a = await upstream((res) => json(res, errorBody, 503, { "x-provider": "a" }));
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }) },
    resilience: fast,
  });
  const res = await rig.post();
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("x-provider"), "a");
  assert.deepEqual((await res.json()) as unknown, errorBody);
  assert.equal(a.seen.length, 3, "maxAttempts defaults to 3");
});

test("with maxAttempts 1 nothing is retried", async () => {
  const a = await failing(503);
  const b = await healthy();
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, maxAttempts: 1 },
  });
  assert.equal((await rig.post()).status, 503);
  assert.equal(b.seen.length, 0);
});

test("client errors are relayed at once, never retried", async () => {
  for (const status of [400, 401, 404, 422]) {
    const a = await failing(status);
    const b = await healthy();
    const rig = await gatewayFor({
      upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
      resilience: fast,
    });
    assert.equal((await rig.post()).status, status);
    assert.equal(a.seen.length, 1, `${status}`);
    assert.equal(b.seen.length, 0, `${status}`);
  }
});

test("a provider that refuses connections falls back to the next", async () => {
  const b = await healthy("from-b");
  const rig = await gatewayFor({
    upstreams: {
      openai: openai({ name: "dead", baseUrl: await deadAddress() }, { name: "b", baseUrl: b.url }),
    },
    resilience: fast,
  });
  const res = await rig.post();
  assert.equal(res.status, 200);
  assert.match(await res.text(), /from-b/);
});

test("no response headers within the first-byte timeout: move on, and cancel the slow attempt", async () => {
  let slowClosed = false;
  const slow = await upstream((res) => {
    res.on("close", () => {
      slowClosed = true;
    });
  });
  const b = await healthy("from-b");
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "slow", baseUrl: slow.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, firstByteTimeoutMs: 150 },
  });
  const startedAt = performance.now();
  const res = await rig.post();
  assert.equal(res.status, 200);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 140 && elapsed < 1500, `took ${elapsed} ms`);
  await waitFor(() => slowClosed);
});

test("when every attempt times out the gateway answers 504", async () => {
  const silent = await upstream(() => {});
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "silent", baseUrl: silent.url }) },
    resilience: { ...fast, firstByteTimeoutMs: 100, maxAttempts: 2 },
  });
  const res = await rig.post();
  assert.equal(res.status, 504);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "upstream_timeout");
  assert.equal(silent.seen.length, 2);
});

test("a reply that goes quiet mid-stream is broken off after the idle timeout and not retried", async () => {
  const stalls = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
  });
  const b = await healthy();
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "stalls", baseUrl: stalls.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, idleTimeoutMs: 150 },
  });
  const res = await rig.post();
  assert.equal(res.status, 200);
  const startedAt = performance.now();
  await assert.rejects(res.text());
  assert.ok(performance.now() - startedAt < 1500);
  assert.equal(b.seen.length, 0, "once a reply has started it cannot move to another provider");
  await waitFor(() => rig.logs.length === 1);
  assert.equal(rig.logLines()[0]?.error, "upstream_idle_timeout");
});

test("the breaker stops sending to a failing provider, then probes it again", async () => {
  const a = await failing(503);
  const b = await healthy();
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, breakerFailureThreshold: 2, breakerOpenMs: 1000 },
  });
  for (let i = 0; i < 2; i++) assert.equal((await rig.post()).status, 200);
  assert.equal(a.seen.length, 2);
  for (let i = 0; i < 3; i++) assert.equal((await rig.post()).status, 200);
  assert.equal(a.seen.length, 2, "while open, a is skipped");
  await new Promise((r) => setTimeout(r, 1050));
  assert.equal((await rig.post()).status, 200);
  assert.equal(a.seen.length, 3, "after the wait, one probe goes to a");
});

test("when every provider's breaker is open the gateway answers 503 without calling anyone", async () => {
  const a = await failing(500);
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }) },
    resilience: { ...fast, maxAttempts: 1, breakerFailureThreshold: 1, breakerOpenMs: 60_000 },
  });
  assert.equal((await rig.post()).status, 500);
  const res = await rig.post();
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "upstream_unavailable");
  assert.equal(a.seen.length, 1);
});

test("a client that leaves mid-reply does not count against the provider", async () => {
  const endless = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(() => res.write("data: tick\n\n"), 20);
    res.on("close", () => clearInterval(timer));
  });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "endless", baseUrl: endless.url }) },
    resilience: { ...fast, idleTimeoutMs: 5000, breakerFailureThreshold: 1, breakerOpenMs: 60_000 },
  });
  for (let i = 0; i < 3; i++) {
    const controller = new AbortController();
    const res = await rig.post("/v1/chat/completions", { signal: controller.signal });
    await (res.body as ReadableStream<Uint8Array>).getReader().read();
    controller.abort();
  }
  await waitFor(() => rig.logs.length === 3);
  assert.equal(endless.seen.length, 3, "the breaker never opened");
});

test("a long Retry-After is not waited out: move to the next provider, or relay the 429", async () => {
  const busy = await failing(429, { "retry-after": "30" });
  const b = await healthy("from-b");
  const withFallback = await gatewayFor({
    upstreams: { openai: openai({ name: "busy", baseUrl: busy.url }, { name: "b", baseUrl: b.url }) },
    resilience: fast,
  });
  assert.equal((await withFallback.post()).status, 200);
  assert.equal(busy.seen.length, 1);

  const alone = await gatewayFor({
    upstreams: { openai: openai({ name: "busy", baseUrl: busy.url }) },
    resilience: fast,
  });
  const res = await alone.post();
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "30");
  assert.equal(busy.seen.length, 2, "not retried against the same busy provider");
});

test("a 429 does not open the breaker", async () => {
  const busy = await failing(429, { "retry-after": "30" });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "busy", baseUrl: busy.url }) },
    resilience: { ...fast, breakerFailureThreshold: 1, breakerOpenMs: 60_000 },
  });
  for (let i = 0; i < 3; i++) assert.equal((await rig.post()).status, 429);
  assert.equal(busy.seen.length, 3);
});

test("retries stop when the retry budget is used up", async () => {
  const a = await failing(503);
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }) },
    resilience: { ...fast, retryBudgetRatio: 0, retryBudgetMinPerSecond: 0, retryBudgetMax: 1 },
  });
  assert.equal((await rig.post()).status, 503);
  assert.equal(a.seen.length, 2, "one retry, paid from the budget");
  assert.equal((await rig.post()).status, 503);
  assert.equal(a.seen.length, 3, "budget empty: no retry");
});

test("a pooled connection the provider already closed is retried on a fresh one, free of charge", async () => {
  const requestsPerSocket = new Map<unknown, number>();
  const provider = await upstream((res) => json(res, { ok: true }));
  // On its second request, each connection is dropped without an answer: what a provider does when it
  // closes an idle keep-alive connection at the moment the gateway reuses it.
  provider.server.prependListener("request", (req) => {
    const count = (requestsPerSocket.get(req.socket) ?? 0) + 1;
    requestsPerSocket.set(req.socket, count);
    if (count > 1) req.socket.destroy();
  });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "p", baseUrl: provider.url }) },
    resilience: {
      ...fast,
      maxAttempts: 1,
      retryBudgetRatio: 0,
      retryBudgetMinPerSecond: 0,
      retryBudgetMax: 0,
    },
  });
  const first = await rig.post();
  assert.equal(first.status, 200);
  await first.text();
  await new Promise((r) => setTimeout(r, 20));
  const second = await rig.post();
  assert.equal(second.status, 200, "the reused connection failed, the fresh one worked");
  assert.equal(requestsPerSocket.size, 2, "the second request really did try the reused connection first");
});

test("connections to one provider are capped", async () => {
  let open = 0;
  let peak = 0;
  const slow = await upstream((res) => {
    open++;
    peak = Math.max(peak, open);
    setTimeout(() => {
      open--;
      json(res, { ok: true });
    }, 80);
  });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "slow", baseUrl: slow.url }) },
    resilience: fast,
    maxSocketsPerUpstream: 2,
  });
  const statuses = await Promise.all(Array.from({ length: 6 }, () => rig.post().then((r) => r.status)));
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200]);
  assert.equal(peak, 2);
});

test("moving to a provider not yet tried does not use the retry budget", async () => {
  const a = await failing(503);
  const b = await healthy("from-b");
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, retryBudgetRatio: 0, retryBudgetMinPerSecond: 0, retryBudgetMax: 0 },
  });
  for (let i = 0; i < 3; i++) {
    const res = await rig.post();
    assert.equal(res.status, 200, `request ${i}`);
    assert.match(await res.text(), /from-b/);
  }
  assert.equal(a.seen.length, 3, "the failing provider got one try per request, never more");
});

test("with the budget empty, a request that has tried every provider stops", async () => {
  const a = await failing(503);
  const b = await failing(502);
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "a", baseUrl: a.url }, { name: "b", baseUrl: b.url }) },
    resilience: { ...fast, retryBudgetRatio: 0, retryBudgetMinPerSecond: 0, retryBudgetMax: 0 },
  });
  assert.equal((await rig.post()).status, 502, "the last answer is relayed");
  assert.deepEqual([a.seen.length, b.seen.length], [1, 1]);
});

test("a provider whose replies keep breaking off after the headers opens the breaker", async () => {
  const breaks = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: x\n\n");
    setTimeout(() => res.destroy(), 10);
  });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "breaks", baseUrl: breaks.url }) },
    resilience: { ...fast, breakerFailureThreshold: 3, breakerOpenMs: 60_000 },
  });
  for (let i = 0; i < 3; i++) await assert.rejects((await rig.post()).text());
  const res = await rig.post();
  assert.equal(res.status, 503, "three broken replies in a row open the breaker");
  assert.equal(breaks.seen.length, 3);
});

test("a discarded error reply that never finishes does not keep its connection", async () => {
  const stuck = await upstream((res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.write("{");
  });
  const b = await healthy();
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "stuck", baseUrl: stuck.url }, { name: "b", baseUrl: b.url }) },
    resilience: fast,
    maxSocketsPerUpstream: 1,
  });
  for (let i = 0; i < 3; i++) {
    const startedAt = performance.now();
    assert.equal((await rig.post()).status, 200);
    const elapsed = performance.now() - startedAt;
    assert.ok(
      elapsed < 250,
      `request ${i} took ${elapsed} ms: it waited for a connection held by a dead reply`,
    );
  }
  assert.equal(stuck.seen.length, 3);
});

test("waiting for a free connection is the gateway being busy, not the provider failing", async () => {
  const silent = await upstream(() => {});
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "silent", baseUrl: silent.url }) },
    resilience: {
      ...fast,
      connectTimeoutMs: 150,
      firstByteTimeoutMs: 2000,
      breakerFailureThreshold: 1,
      breakerOpenMs: 60_000,
    },
    maxSocketsPerUpstream: 1,
  });
  const holder = rig.post();
  await waitFor(() => silent.seen.length === 1);
  const startedAt = performance.now();
  const queued = await rig.post();
  assert.equal(queued.status, 503);
  assert.equal(((await queued.json()) as { error: { code: string } }).error.code, "gateway_busy");
  assert.ok(performance.now() - startedAt < 1000);
  assert.equal(silent.seen.length, 1, "the queued request never reached the provider");
  void holder.catch(() => {});
});

test("Retry-After is read as seconds or a date; anything unreadable means wait too long", () => {
  assert.equal(retryAfterMs(undefined), 0);
  assert.equal(retryAfterMs("2"), 2000);
  assert.equal(retryAfterMs("0"), 0);
  assert.equal(retryAfterMs("-5"), 0);
  assert.ok(Math.abs(retryAfterMs(new Date(Date.now() + 10_000).toUTCString()) - 10_000) < 1500);
  assert.equal(retryAfterMs(new Date(Date.now() - 10_000).toUTCString()), 0);
  for (const odd of ["Infinity", "soon", "", "  "])
    assert.equal(retryAfterMs(odd), Number.POSITIVE_INFINITY, odd);
});

test("a 503 with a long Retry-After moves on instead of trying the same provider again", async () => {
  const resting = await failing(503, { "retry-after": "30" });
  const rig = await gatewayFor({
    upstreams: { openai: openai({ name: "resting", baseUrl: resting.url }) },
    resilience: fast,
  });
  const res = await rig.post();
  assert.equal(res.status, 503);
  assert.equal(resting.seen.length, 1);
});
