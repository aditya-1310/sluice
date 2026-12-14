import assert from "node:assert/strict";
import { after, test } from "node:test";
import { SseParser } from "../sse/parser.ts";
import { scriptFor, validateProfile } from "./profile.ts";
import { type MockServer, startMockServer } from "./server.ts";
import { countTokens } from "./tokens.ts";

const servers: MockServer[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

async function mockWith(profile: Record<string, unknown>): Promise<MockServer> {
  const server = await startMockServer(validateProfile(profile));
  servers.push(server);
  return server;
}

const fast = {
  ttftMs: { min: 5, max: 5 },
  tokenIntervalMs: { min: 0, max: 0 },
  outputTokens: { min: 6, max: 6 },
};
const prompt = {
  model: "mock-model",
  messages: [{ role: "user", content: "say six words about tests please" }],
};

function chat(mock: MockServer, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
}

// biome-ignore lint/suspicious/noExplicitAny: tests read loosely typed JSON bodies
async function readJson(res: Response | Promise<Response>): Promise<any> {
  return (await res).json();
}

interface StreamRead {
  events: string[];
  firstEventMs: number;
  failed: boolean;
}

/** Reads an SSE body to the end. `failed` is true when the connection broke before a clean end. */
async function readStream(res: Response, startedAt: number): Promise<StreamRead> {
  const parser = new SseParser();
  const out: StreamRead = { events: [], firstEventMs: -1, failed: false };
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const events = parser.push(chunk);
      if (events.length > 0 && out.firstEventMs < 0) out.firstEventMs = performance.now() - startedAt;
      out.events.push(...events);
    }
  } catch {
    out.failed = true;
  }
  return out;
}

function contentOf(events: string[]): string {
  return events
    .filter((e) => e !== "[DONE]")
    .map((e) => JSON.parse(e).choices[0]?.delta?.content ?? "")
    .join("");
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("non-streaming reply has the OpenAI shape and honest token counts", async () => {
  const mock = await mockWith(fast);
  const res = await chat(mock, prompt);
  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices[0].message.role, "assistant");
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.equal(body.usage.prompt_tokens, 6);
  assert.equal(body.usage.completion_tokens, 6);
  assert.equal(body.usage.total_tokens, 12);
  assert.equal(countTokens(body.choices[0].message.content), 6);
});

test("streaming reply sends one chunk per token, then a finish chunk, then [DONE]", async () => {
  const mock = await mockWith(fast);
  const res = await chat(mock, { ...prompt, stream: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const { events, failed } = await readStream(res, performance.now());
  assert.equal(failed, false);
  assert.equal(events.at(-1), "[DONE]");
  const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
  assert.equal(chunks.length, 7, "6 token chunks and 1 finish chunk");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
  assert.equal(countTokens(contentOf(events)), 6);
  assert.ok(
    chunks.every((c) => c.usage === undefined),
    "usage is only sent when asked for",
  );
});

test("streaming includes a usage chunk when stream_options.include_usage is set", async () => {
  const mock = await mockWith(fast);
  const res = await chat(mock, { ...prompt, stream: true, stream_options: { include_usage: true } });
  const { events } = await readStream(res, performance.now());
  const usageChunk = JSON.parse(events.at(-2) as string);
  assert.deepEqual(usageChunk.choices, []);
  assert.deepEqual(usageChunk.usage, { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 });
});

test("the ledger matches what the replies reported", async () => {
  const mock = await mockWith({ ...fast, outputTokens: { min: 1, max: 40 } });
  let completion = 0;
  for (let i = 0; i < 10; i++) {
    const body = await readJson(chat(mock, prompt, { "x-request-id": `ledger-${i}` }));
    completion += body.usage.completion_tokens;
  }
  const totals = mock.ledger.totals();
  assert.equal(totals.requests, 10);
  assert.equal(totals.promptTokens, 60);
  assert.equal(totals.completionTokens, completion);
  assert.deepEqual(totals.byStatus, { "200": 10 });

  const viaHttp = await readJson(fetch(`${mock.url}/_mock/ledger`));
  assert.deepEqual(viaHttp.totals, totals);
  assert.equal(viaHttp.entries, undefined, "entries only on request");
  const withEntries = await readJson(fetch(`${mock.url}/_mock/ledger?entries=1`));
  assert.equal(withEntries.entries.length, 10);

  assert.equal((await fetch(`${mock.url}/_mock/reset`, { method: "POST" })).status, 204);
  assert.equal(mock.ledger.totals().requests, 0);
});

test("a request id gets the same scripted reply on every run", async () => {
  const mock = await mockWith({ ...fast, seed: 7, outputTokens: { min: 1, max: 200 } });
  const headers = { "x-request-id": "pair-123" };
  const first = await readJson(chat(mock, prompt, headers));
  mock.reset();
  const second = await readJson(chat(mock, prompt, headers));
  const expected = scriptFor(mock.profile, "pair-123").outputTokens;
  assert.equal(first.usage.completion_tokens, expected);
  assert.equal(second.usage.completion_tokens, expected);
});

test("the first token arrives after the scripted delay, not before", async () => {
  const mock = await mockWith({ ...fast, ttftMs: { min: 80, max: 80 } });
  const startedAt = performance.now();
  const res = await chat(mock, { ...prompt, stream: true });
  const { firstEventMs } = await readStream(res, startedAt);
  assert.ok(firstEventMs >= 80, `first token after ${firstEventMs} ms`);
  assert.ok(firstEventMs < 2000, `first token after ${firstEventMs} ms`);
});

test("a latency spike is added on top of the scripted delay", async () => {
  const mock = await mockWith({ ...fast, ttftMs: { min: 20, max: 20 }, spikeRate: 1, spikeMs: 100 });
  const startedAt = performance.now();
  const res = await chat(mock, { ...prompt, stream: true });
  const { firstEventMs } = await readStream(res, startedAt);
  assert.ok(firstEventMs >= 115, `first token after ${firstEventMs} ms`);
});

test("an injected error is a 503 that bills nothing", async () => {
  const mock = await mockWith({ ...fast, errorRate: 1 });
  const res = await chat(mock, prompt);
  assert.equal(res.status, 503);
  assert.equal((await readJson(res)).error.type, "server_error");
  assert.deepEqual(mock.ledger.totals(), {
    requests: 1,
    byStatus: { "503": 1 },
    promptTokens: 0,
    completionTokens: 0,
  });
});

test("an injected rate limit is a 429 with Retry-After", async () => {
  const mock = await mockWith({ ...fast, rateLimitRate: 1 });
  const res = await chat(mock, prompt);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "1");
  assert.equal((await readJson(res)).error.type, "rate_limit_exceeded");
  assert.equal(mock.ledger.totals().completionTokens, 0);
});

test("a hang stops the stream partway, breaks the connection, and bills what was sent", async () => {
  const mock = await mockWith({ ...fast, outputTokens: { min: 10, max: 10 }, hangRate: 1, hangMs: 60 });
  const id = "hang-1";
  const expectedTokens = scriptFor(mock.profile, id).hangAfter;
  const res = await chat(mock, { ...prompt, stream: true }, { "x-request-id": id });
  const { events, failed } = await readStream(res, performance.now());
  assert.equal(failed, true, "the connection must break, not end cleanly");
  assert.ok(!events.includes("[DONE]"));
  assert.equal(countTokens(contentOf(events)), expectedTokens);
  await waitFor(() => mock.ledger.entries().length === 1);
  const entry = mock.ledger.entries()[0];
  assert.equal(entry?.completionTokens, expectedTokens);
  assert.equal(entry?.truncated, true);
});

test("a client that disconnects mid-stream is recorded as 499 with the tokens sent so far", async () => {
  const mock = await mockWith({
    ...fast,
    tokenIntervalMs: { min: 30, max: 30 },
    outputTokens: { min: 20, max: 20 },
  });
  const controller = new AbortController();
  const res = await chat(mock, { ...prompt, stream: true }, {}, controller.signal);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  controller.abort();
  await waitFor(() => mock.ledger.entries().length === 1);
  const entry = mock.ledger.entries()[0];
  assert.equal(entry?.status, 499);
  assert.ok((entry?.completionTokens ?? 99) < 20);
  assert.equal(entry?.truncated, true);
});

test("bad input gets a clear 4xx", async () => {
  const mock = await mockWith(fast);
  assert.equal((await chat(mock, "{not json")).status, 400);
  assert.equal((await chat(mock, { model: "m" })).status, 400);
  assert.equal((await fetch(`${mock.url}/v1/unknown`)).status, 404);
  assert.equal((await fetch(`${mock.url}/v1/chat/completions`)).status, 405);
  assert.equal((await fetch(`${mock.url}/healthz`)).status, 200);
  assert.equal(mock.ledger.totals().requests, 0, "rejected requests are not billed or counted");
});

test("an oversized body gets a 413, not a dropped connection", async () => {
  const mock = await mockWith(fast);
  const res = await chat(mock, { ...prompt, padding: "x".repeat(2 * 1024 * 1024) });
  assert.equal(res.status, 413);
  assert.equal(mock.ledger.totals().requests, 0);
});

test("message content given as parts is counted like plain text", async () => {
  const mock = await mockWith(fast);
  const content = [
    { type: "text", text: "three small words" },
    { type: "image_url", image_url: { url: "data:," } },
    { type: "text", text: "and two" },
  ];
  const body = await readJson(chat(mock, { model: "m", messages: [{ role: "user", content }] }));
  assert.equal(body.usage.prompt_tokens, 5);
});

test("a hang without streaming breaks the connection before any reply", async () => {
  const mock = await mockWith({ ...fast, hangRate: 1, hangMs: 40 });
  await assert.rejects(chat(mock, prompt));
  await waitFor(() => mock.ledger.entries().length === 1);
  const entry = mock.ledger.entries()[0];
  assert.equal(entry?.truncated, true);
  assert.equal(entry?.completionTokens, 0);
});

test("a repeated request id is scripted as a new attempt, so a retry can succeed", async () => {
  const mock = await mockWith({ ...fast, errorRate: 0.5, seed: 11 });
  const id = Array.from({ length: 200 }, (_, i) => `retry-${i}`).find(
    (candidate) =>
      scriptFor(mock.profile, candidate).fault === "error" &&
      scriptFor(mock.profile, `${candidate}#1`).fault === "none",
  ) as string;
  const headers = { "x-request-id": id };
  assert.equal((await chat(mock, prompt, headers)).status, 503, "attempt 0 is scripted from the id itself");
  assert.equal((await chat(mock, prompt, headers)).status, 200, "attempt 1 is scripted from id#1");
  await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
  assert.equal((await chat(mock, prompt, headers)).status, 503, "a reset starts the count again");
});

test("requests without an id are not remembered", async () => {
  const mock = await mockWith(fast);
  for (let i = 0; i < 5; i++) await chat(mock, prompt);
  assert.equal(mock.rememberedIds(), 0);
  await chat(mock, prompt, { "x-request-id": "kept" });
  assert.equal(mock.rememberedIds(), 1);
});

test("the mock serves deterministic embeddings that are similar for similar text", async () => {
  const mock = await mockWith(fast);
  const embed = async (input: string | string[]) =>
    readJson(
      fetch(`${mock.url}/v1/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "e", input }),
      }),
    );
  const one = await embed("What is the capital of France?");
  const again = await embed("What is the capital of France?");
  assert.deepEqual(one.data[0].embedding, again.data[0].embedding, "same text, same vector");
  const batch = await embed(["what is the capital of france", "how do I bake bread"]);
  assert.equal(batch.data.length, 2);
  const cos = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] as number), 0);
  const [france, bread] = batch.data.map((d: { embedding: number[] }) => d.embedding);
  assert.ok(cos(one.data[0].embedding, france) > 0.99, "case and punctuation do not matter");
  assert.ok(cos(france, bread) < 0.5, "unrelated text is far apart");
  assert.equal(mock.ledger.totals().requests, 0, "embeddings are not chat requests");
});
