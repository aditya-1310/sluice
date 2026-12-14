import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayFor, json, upstream } from "./test-helpers.ts";

const fast = { firstByteTimeoutMs: 2000, backoffBaseMs: 1, breakerFailureThreshold: 0 };
const pii = { mask: ["email", "phone", "card"] };

/** A provider that echoes the user's text back, so placeholders come back in the reply. */
async function echoProvider() {
  return upstream((res, seen) => {
    const request = JSON.parse(seen.body.toString());
    const text = request.messages.at(-1).content;
    json(res, {
      choices: [{ message: { content: `You said: ${text}` } }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    });
  });
}

test("the provider sees placeholders, the client gets its own data back", async () => {
  const provider = await echoProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  const res = await rig.post("/v1/chat/completions", {
    body: JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: "I am ann@x.io, ring +1 212-555-0187" }],
    }),
  });
  const text = await res.text();
  assert.equal(JSON.parse(text).choices[0].message.content, "You said: I am ann@x.io, ring +1 212-555-0187");
  assert.equal(res.headers.get("content-length"), String(Buffer.byteLength(text)));
  const sent = provider.seen[0]?.body.toString() ?? "";
  assert.ok(!sent.includes("ann@x.io") && !sent.includes("555-0187"), "no personal data left the gateway");
  assert.match(sent, /<EMAIL_1>/);
});

test("a request with nothing to mask is forwarded byte for byte", async () => {
  const provider = await echoProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  const body = '{"model":"m",  "messages":[{"role":"user","content":"nothing personal"}]}';
  await (await rig.post("/v1/chat/completions", { body })).text();
  assert.equal(provider.seen[0]?.body.toString(), body);
});

test("a streamed reply is unmasked even when a placeholder is split across events", async () => {
  const provider = await upstream((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const piece of ["Mailing <EMA", "IL_1> now", "."]) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  const res = await rig.post("/v1/chat/completions", {
    body: JSON.stringify({
      model: "m",
      stream: true,
      messages: [{ role: "user", content: "email ann@x.io" }],
    }),
  });
  const stream = await res.text();
  const text = stream
    .split("\n\n")
    .filter((b) => b.startsWith("data: {"))
    .map((b) => JSON.parse(b.slice(6)).choices[0].delta.content ?? "")
    .join("");
  assert.equal(text, "Mailing ann@x.io now.");
  assert.match(stream, /data: \[DONE\]/);
});

test("masked requests skip the cache", async () => {
  const provider = await echoProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
    cache: { exact: true },
  });
  const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "I am ann@x.io" }] });
  const first = await rig.post("/v1/chat/completions", { body });
  assert.equal(first.headers.get("x-sluice-cache"), "off");
  await first.text();
  await (await rig.post("/v1/chat/completions", { body })).text();
  assert.equal(provider.seen.length, 2);
});

test("without pii configured nothing is masked", async () => {
  const provider = await echoProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
  });
  await (
    await rig.post("/v1/chat/completions", {
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "I am ann@x.io" }] }),
    })
  ).text();
  assert.match(provider.seen[0]?.body.toString() ?? "", /ann@x\.io/);
});

test("embeddings input is masked too", async () => {
  const provider = await upstream((res) => json(res, { data: [{ index: 0, embedding: [1, 0] }] }));
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  await (
    await rig.post("/v1/embeddings", { body: JSON.stringify({ model: "e", input: "ann@x.io" }) })
  ).text();
  assert.ok(!(provider.seen[0]?.body.toString() ?? "").includes("ann@x.io"));
});

test("with masking on, a body that is not a JSON object is refused instead of forwarded", async () => {
  const provider = await echoProvider();
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  const res = await rig.post("/v1/chat/completions", { body: "ann@x.io, not json" });
  assert.equal(res.status, 400);
  assert.equal(provider.seen.length, 0);
});

test("every attempt, including a fallback, sends the masked body", async () => {
  const failing = await upstream((res) => json(res, { error: {} }, 503));
  const good = await echoProvider();
  const rig = await gatewayFor({
    upstreams: {
      openai: [
        { name: "a", baseUrl: failing.url, apiKeyEnv: null },
        { name: "b", baseUrl: good.url, apiKeyEnv: null },
      ],
    },
    resilience: fast,
    pii,
  });
  const res = await rig.post("/v1/chat/completions", {
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "ann@x.io" }] }),
  });
  assert.match(await res.text(), /ann@x\.io/);
  for (const seen of [...failing.seen, ...good.seen]) assert.ok(!seen.body.toString().includes("ann@x.io"));
});

test("GET /v1/models with an empty body still works when personal-data masking is on", async () => {
  const provider = await upstream((res) =>
    json(res, { object: "list", data: [{ id: "openai/gpt-oss-20b" }] }),
  );
  const rig = await gatewayFor({
    upstreams: { openai: { baseUrl: provider.url, apiKeyEnv: null } },
    resilience: fast,
    pii,
  });
  const res = await fetch(`${rig.gateway.url}/v1/models`, {
    headers: { authorization: `Bearer ${rig.key}` },
  });
  assert.equal(res.status, 200);
  assert.equal(provider.seen.length, 1);
});
