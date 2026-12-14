import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { validateProfile } from "../mockllm/profile.ts";
import { type MockServer, startMockServer } from "../mockllm/server.ts";
import { runScenario } from "./runner.ts";
import { validateScenario } from "./scenario.ts";

const servers: MockServer[] = [];
const extraServers: http.Server[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  for (const server of extraServers) {
    server.closeAllConnections();
    server.close();
  }
});

/** A one-off server for replies the mock never produces. Returns the URL to aim a scenario at. */
async function serverReplying(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  extraServers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
}

async function mockWith(profile: Record<string, unknown>): Promise<MockServer> {
  const server = await startMockServer(validateProfile(profile));
  servers.push(server);
  return server;
}

const quick = {
  ttftMs: { min: 20, max: 20 },
  tokenIntervalMs: { min: 0, max: 0 },
  outputTokens: { min: 5, max: 5 },
};

function scenario(mock: MockServer, overrides: Record<string, unknown> = {}) {
  return validateScenario({
    name: "test",
    url: `${mock.url}/v1/chat/completions`,
    rate: 50,
    durationS: 1,
    promptWords: 8,
    ...overrides,
  });
}

test("a plain run sends every scheduled request and they all succeed", async () => {
  const mock = await mockWith(quick);
  const result = await runScenario(scenario(mock));
  assert.equal(result.scheduled, 50);
  assert.equal(result.measured, 50);
  assert.deepEqual(result.outcomes, { ok: 50 });
  assert.equal(result.totalUs.count, 50);
  assert.ok(result.totalUs.p50Us >= 18_000, `p50 total ${result.totalUs.p50Us} us`);
  assert.equal(result.scenario.name, "test");
  assert.equal(typeof result.env.nodeVersion, "string");
  assert.ok(result.achievedRps > 30 && result.achievedRps < 70, `achieved ${result.achievedRps} rps`);
  assert.equal(mock.ledger.totals().requests, 50);
});

test("request ids are the seed and the request number, so paired runs line up", async () => {
  const mock = await mockWith(quick);
  await runScenario(scenario(mock, { rate: 20, seed: 5 }));
  const ids = mock.ledger
    .entries()
    .map((e) => e.requestId)
    .sort();
  assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => `5-${i}`).sort());
});

test("streaming runs measure time to first token separately from total time", async () => {
  const mock = await mockWith({
    ttftMs: { min: 50, max: 50 },
    tokenIntervalMs: { min: 10, max: 10 },
    outputTokens: { min: 5, max: 5 },
  });
  const result = await runScenario(scenario(mock, { rate: 20, stream: true }));
  assert.deepEqual(result.outcomes, { ok: 20 });
  assert.ok(
    result.ttftUs.p50Us >= 48_000 && result.ttftUs.p50Us < 150_000,
    `p50 ttft ${result.ttftUs.p50Us} us`,
  );
  assert.ok(
    result.totalUs.p50Us >= result.ttftUs.p50Us + 30_000,
    "4 more tokens at 10 ms each follow the first",
  );
});

test("sending is open loop: slow replies do not delay later requests", async () => {
  const mock = await mockWith({ ...quick, ttftMs: { min: 300, max: 300 } });
  const result = await runScenario(scenario(mock, { rate: 40, durationS: 0.5 }));
  assert.equal(result.scheduled, 20);
  assert.deepEqual(result.outcomes, { ok: 20 });
  // Steady state is rate x reply time = 40/s x 0.3 s = 12 in flight. A closed loop would never exceed 1.
  assert.ok(result.peakInFlight >= 8, `only ${result.peakInFlight} requests were ever in flight together`);
  assert.ok(result.schedLagUs.p99Us < 250_000, `p99 scheduling lag ${result.schedLagUs.p99Us} us`);
  assert.ok(result.wallS < 3, `run took ${result.wallS} s; a closed loop would take 6 s`);
});

test("failures are counted by kind and kept out of the latency numbers", async () => {
  const errors = await runScenario(scenario(await mockWith({ ...quick, errorRate: 1 }), { rate: 20 }));
  assert.deepEqual(errors.outcomes, { http_5xx: 20 });
  assert.equal(errors.totalUs.count, 0);

  const limited = await runScenario(scenario(await mockWith({ ...quick, rateLimitRate: 1 }), { rate: 20 }));
  assert.deepEqual(limited.outcomes, { http_429: 20 });

  const hung = await runScenario(
    scenario(await mockWith({ ...quick, outputTokens: { min: 10, max: 10 }, hangRate: 1, hangMs: 40 }), {
      rate: 20,
      stream: true,
    }),
  );
  assert.deepEqual(hung.outcomes, { stream_truncated: 20 });
});

test("a reply slower than the timeout counts as a timeout", async () => {
  const mock = await mockWith({ ...quick, ttftMs: { min: 500, max: 500 } });
  const result = await runScenario(scenario(mock, { rate: 20, durationS: 0.5, timeoutMs: 100 }));
  assert.deepEqual(result.outcomes, { timeout: 10 });
});

test("a server that is not there counts as no response", async () => {
  const mock = await mockWith(quick);
  const deadUrl = `${mock.url}/v1/chat/completions`;
  await mock.close();
  const result = await runScenario(
    validateScenario({ name: "dead", url: deadUrl, rate: 20, durationS: 0.5 }),
  );
  assert.deepEqual(result.outcomes, { no_response: 10 });
});

test("requests over the in-flight cap are dropped and reported, never silently delayed", async () => {
  const mock = await mockWith({ ...quick, ttftMs: { min: 800, max: 800 } });
  const result = await runScenario(scenario(mock, { rate: 100, durationS: 0.3, maxInFlight: 5 }));
  assert.equal(result.scheduled, 30);
  assert.equal(result.outcomes.ok, 5);
  assert.equal(result.outcomes.dropped, 25);
  assert.equal(result.peakInFlight, 5);
});

test("warm-up requests are sent but left out of the results", async () => {
  const mock = await mockWith(quick);
  const result = await runScenario(scenario(mock, { rate: 20, durationS: 1, warmupS: 0.5 }));
  assert.equal(result.scheduled, 20);
  assert.equal(result.measured, 10);
  assert.deepEqual(result.outcomes, { ok: 10 });
  assert.equal(mock.ledger.totals().requests, 20);
});

test("the load generator reports its own health", async () => {
  const mock = await mockWith(quick);
  const result = await runScenario(scenario(mock, { rate: 20 }));
  assert.equal(result.schedLagUs.count, 20);
  assert.ok(result.loopDelayMs.p99 >= 0 && result.loopDelayMs.max >= result.loopDelayMs.p99);
});

test("a reply that never starts counts as no response", async () => {
  const mock = await mockWith({ ...quick, hangRate: 1, hangMs: 40 });
  const result = await runScenario(scenario(mock, { rate: 20, durationS: 0.5 }));
  assert.deepEqual(result.outcomes, { no_response: 10 });
});

test("an error sent inside a 200 stream is a bad reply, not a success", async () => {
  const url = await serverReplying((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"error":{"message":"overloaded"}}\n\ndata: [DONE]\n\n');
  });
  const result = await runScenario(
    validateScenario({ name: "err", url, rate: 20, durationS: 0.5, stream: true }),
  );
  assert.deepEqual(result.outcomes, { bad_reply: 10 });
  assert.equal(result.totalUs.count, 0);
});

test("a 200 reply that is not a chat completion is a bad reply", async () => {
  const url = await serverReplying((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>something else answered</html>");
  });
  const result = await runScenario(validateScenario({ name: "html", url, rate: 20, durationS: 0.5 }));
  assert.deepEqual(result.outcomes, { bad_reply: 10 });
});

test("time to first token waits for real content, not the role-only opening chunk", async () => {
  const url = await serverReplying((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'), 100);
  });
  const result = await runScenario(
    validateScenario({ name: "role", url, rate: 20, durationS: 0.5, stream: true }),
  );
  assert.deepEqual(result.outcomes, { ok: 10 });
  assert.ok(result.ttftUs.minUs >= 95_000, `fastest ttft ${result.ttftUs.minUs} us`);
});

test("extra headers are sent with every request and stay out of the result", async () => {
  const seen: (string | undefined)[] = [];
  const url = await serverReplying((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  const result = await runScenario(validateScenario({ name: "auth", url, rate: 20, durationS: 0.5 }), {
    authorization: "Bearer sk-test-only",
  });
  assert.deepEqual(result.outcomes, { ok: 10 });
  assert.deepEqual(new Set(seen), new Set(["Bearer sk-test-only"]));
  assert.ok(
    !JSON.stringify(result).includes("sk-test-only"),
    "a key must never be written into a result file",
  );
});

test("with distinctPrompts, requests draw from that many different prompts, the same way every run", async () => {
  const bodies: string[] = [];
  const url = await serverReplying(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  const run = () =>
    runScenario(validateScenario({ name: "pool", url, rate: 40, durationS: 1, distinctPrompts: 5, seed: 3 }));
  await run();
  const first = [...bodies];
  bodies.length = 0;
  await run();
  assert.equal(new Set(first).size, 5, "all five prompts were used");
  assert.deepEqual(bodies.sort(), first.sort(), "the same prompts, the same number of times");
});
