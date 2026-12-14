import assert from "node:assert/strict";
import { test } from "node:test";
import { type CachedReply, ReplyStore, splitRequest, VectorIndex } from "./cache.ts";

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}
const reply = (size: number, tag = "r"): CachedReply => ({
  body: Buffer.alloc(size, tag),
  contentType: "application/json",
  usage: undefined,
});

test("the store returns what was put in, until it is too old", () => {
  const c = clock();
  const store = new ReplyStore({ maxBytes: 1000, ttlMs: 100 }, c.now);
  store.set("a", reply(10));
  assert.equal(store.get("a")?.body.length, 10);
  c.advance(100);
  assert.equal(store.get("a"), undefined, "expired at the TTL");
  assert.equal(store.size(), 0, "expired entries are removed when found");
});

test("the least recently used entries go first when the byte budget is full", () => {
  const store = new ReplyStore({ maxBytes: 300, ttlMs: 60_000 }, clock().now);
  store.set("a", reply(100));
  store.set("b", reply(100));
  store.set("c", reply(100));
  store.get("a"); // a is now the most recently used
  store.set("d", reply(100));
  assert.ok(store.get("a"), "recently read, kept");
  assert.equal(store.get("b"), undefined, "least recently used, evicted");
  assert.ok(store.get("c"));
  assert.ok(store.get("d"));
  assert.equal(store.bytes(), 300);
});

test("an entry larger than the whole budget is not stored, and replacing an entry frees its old size", () => {
  const store = new ReplyStore({ maxBytes: 100, ttlMs: 60_000 }, clock().now);
  store.set("big", reply(101));
  assert.equal(store.get("big"), undefined);
  store.set("a", reply(80));
  store.set("a", reply(20));
  assert.equal(store.bytes(), 20);
});

test("the vector index finds the closest stored vector above the threshold", () => {
  const index = new VectorIndex(10);
  index.add([1, 0, 0], "x");
  index.add([0, 1, 0], "y");
  index.add([0.9, 0.1, 0], "close-to-x");
  assert.deepEqual(index.search([1, 0.05, 0], 0.9), {
    key: "x",
    similarity: index.search([1, 0.05, 0], 0)?.similarity,
  });
  assert.equal(index.search([0, 0, 1], 0.5), undefined, "nothing similar enough");
  assert.equal(index.search([1, 0], 0.1), undefined, "a vector of another length is never compared");
});

test("vectors are normalised, so length does not matter, only direction", () => {
  const index = new VectorIndex(10);
  index.add([10, 0], "long");
  const hit = index.search([0.001, 0], 0.999);
  assert.equal(hit?.key, "long");
  assert.ok(Math.abs((hit?.similarity ?? 0) - 1) < 1e-6);
});

test("the index keeps at most its capacity, dropping the oldest", () => {
  const index = new VectorIndex(2);
  index.add([1, 0], "first");
  index.add([0, 1], "second");
  index.add([1, 1], "third");
  assert.equal(index.search([1, 0], 0.99), undefined, "first was dropped");
  assert.equal(index.search([0, 1], 0.99)?.key, "second");
  assert.equal(index.size(), 2);
});

test("OpenAI request: the conversation is separated from everything that must match exactly", () => {
  const a = splitRequest(
    Buffer.from(
      JSON.stringify({
        model: "m",
        temperature: 0,
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: [{ type: "text", text: "What is the capital of France?" }] },
        ],
      }),
    ),
    "openai",
  );
  const b = splitRequest(
    Buffer.from(
      JSON.stringify({
        temperature: 0,
        model: "m",
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "what's the capital of France" },
        ],
      }),
    ),
    "openai",
  );
  assert.ok(a && b);
  assert.equal(a.scope, b.scope, "same model, settings and system prompt, in any key order");
  assert.match(a.text, /capital of France/);
  assert.doesNotMatch(a.text, /Be brief/, "the system prompt is part of the scope, not the compared text");
});

test("anything outside the conversation changes the scope", () => {
  const base = { model: "m", temperature: 0, messages: [{ role: "user", content: "hi" }] };
  const scope = (over: Record<string, unknown>) =>
    splitRequest(Buffer.from(JSON.stringify({ ...base, ...over })), "openai")?.scope;
  const original = scope({});
  for (const change of [
    { model: "other" },
    { temperature: 1 },
    { stream: true },
    { tools: [{ type: "function", function: { name: "f" } }] },
    { messages: [{ role: "system", content: "x" }, ...base.messages] },
  ]) {
    assert.notEqual(scope(change), original, JSON.stringify(change));
  }
});

test("Anthropic request: the system field is scope, the messages are compared", () => {
  const split = (system: string, question: string) =>
    splitRequest(
      Buffer.from(JSON.stringify({ model: "m", system, messages: [{ role: "user", content: question }] })),
      "anthropic",
    );
  const a = split("You are terse.", "capital of France?");
  const b = split("You are terse.", "France capital?");
  const c = split("You are verbose.", "capital of France?");
  assert.equal(a?.scope, b?.scope);
  assert.notEqual(a?.scope, c?.scope);
  assert.match(a?.text ?? "", /capital of France/);
});

test("a request that is not a JSON chat request cannot be split", () => {
  assert.equal(splitRequest(Buffer.from("not json"), "openai"), undefined);
  assert.equal(splitRequest(Buffer.from('{"model":"m"}'), "openai"), undefined);
  assert.equal(splitRequest(Buffer.from('{"messages":[]}'), "openai"), undefined);
});

test("conversations with tool calls, tool results, images or other non-text parts are never compared", () => {
  const open = (messages: unknown[]) =>
    splitRequest(Buffer.from(JSON.stringify({ model: "m", messages })), "openai");
  const anthropic = (messages: unknown[]) =>
    splitRequest(Buffer.from(JSON.stringify({ model: "m", messages })), "anthropic");
  assert.equal(
    open([{ role: "user", content: [{ type: "image_url", image_url: { url: "cat.png" } }] }]),
    undefined,
  );
  assert.equal(
    open([
      { role: "assistant", content: null, tool_calls: [{ id: "1" }] },
      { role: "user", content: "hi" },
    ]),
    undefined,
  );
  assert.equal(
    open([
      { role: "tool", tool_call_id: "1", content: "rain" },
      { role: "user", content: "hi" },
    ]),
    undefined,
  );
  assert.equal(
    anthropic([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "sun" }] },
      { role: "user", content: "and tomorrow?" },
    ]),
    undefined,
  );
  assert.equal(
    anthropic([
      {
        role: "user",
        content: [
          { type: "image", source: {} },
          { type: "text", text: "what is this?" },
        ],
      },
    ]),
    undefined,
  );
});

test("only the last user turn is compared; everything before it must match exactly", () => {
  const split = (earlier: string, last: string) =>
    splitRequest(
      Buffer.from(
        JSON.stringify({
          model: "m",
          messages: [
            { role: "user", content: earlier },
            { role: "assistant", content: "ok" },
            { role: "user", content: last },
          ],
        }),
      ),
      "openai",
    );
  const a = split("Plan a trip to Paris.", "What should I pack?");
  const b = split("Plan a trip to Paris.", "what should I pack");
  const c = split("Plan a trip to Iceland.", "What should I pack?");
  assert.equal(a?.scope, b?.scope);
  assert.notEqual(a?.scope, c?.scope, "a different history is a different question");
  assert.equal(a?.text, "What should I pack?");
});

test("a very long question is not compared", () => {
  const long = "x ".repeat(10_000);
  assert.equal(
    splitRequest(Buffer.from(JSON.stringify({ messages: [{ role: "user", content: long }] })), "openai"),
    undefined,
  );
});

test("search skips entries the caller no longer has, and adding a key again replaces its vector", () => {
  const index = new VectorIndex(10);
  index.add([1, 0], "gone");
  index.add([0.9, 0.1], "alive");
  assert.equal(index.search([1, 0], 0.5, (key) => key !== "gone")?.key, "alive");
  index.add([0, 1], "alive");
  assert.equal(index.size(), 2, "same key, same slot");
  assert.equal(
    index.search([0.9, 0.1], 0.99, (key) => key !== "gone"),
    undefined,
  );
});

test("a threshold of exactly 1 still matches an identical vector despite float rounding", () => {
  const index = new VectorIndex(2);
  const v = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
  index.add(v, "same");
  assert.equal(index.search(v, 1)?.key, "same");
});

test("the first vector fixes the length; one of another length is not stored", () => {
  const index = new VectorIndex(100);
  for (let i = 0; i < 40; i++) assert.equal(index.add([1, i, 0], `k${i}`), true, "storage grows as needed");
  assert.equal(index.add([1, 0], "short"), false);
  assert.equal(index.size(), 40);
  assert.equal(index.search([1, 39, 0], 0.999)?.key, "k39");
});
