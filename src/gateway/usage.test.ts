import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, inspectRequest, UsageReader } from "./usage.ts";

function readAll(contentType: string, surface: "openai" | "anthropic", text: string, chunkSize = 7) {
  const reader = new UsageReader(contentType, surface);
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += chunkSize) reader.push(bytes.subarray(i, i + chunkSize));
  return reader.result();
}

test("OpenAI whole reply: cached tokens are split out of the prompt count", () => {
  const body = JSON.stringify({
    choices: [{ message: { content: "hi" } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } },
  });
  assert.deepEqual(readAll("application/json", "openai", body), {
    inputTokens: 20,
    cachedInputTokens: 100,
    cacheWriteTokens: 0,
    outputTokens: 30,
  });
});

test("OpenAI stream: the usage chunk at the end, however the bytes are split", () => {
  const stream = [
    'data: {"choices":[{"delta":{"role":"assistant"}}]}',
    'data: {"choices":[{"delta":{"content":"hi"}}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}',
    "data: [DONE]",
  ]
    .map((line) => `${line}\n\n`)
    .join("");
  for (const size of [1, 3, 7, 1000]) {
    assert.deepEqual(readAll("text/event-stream; charset=utf-8", "openai", stream, size), {
      inputTokens: 7,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 2,
    });
  }
});

test("OpenAI stream without a usage chunk reports nothing", () => {
  const stream = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  assert.equal(readAll("text/event-stream", "openai", stream), undefined);
});

test("Anthropic whole reply: cache reads and writes are kept apart", () => {
  const body = JSON.stringify({
    content: [{ type: "text", text: "hi" }],
    usage: {
      input_tokens: 15,
      output_tokens: 40,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
    },
  });
  assert.deepEqual(readAll("application/json", "anthropic", body), {
    inputTokens: 15,
    cachedInputTokens: 900,
    cacheWriteTokens: 50,
    outputTokens: 40,
  });
});

test("Anthropic stream: input from message_start, final output from message_delta", () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"cache_read_input_tokens":10,"output_tokens":1}}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ]
    .map((e) => `${e}\n\n`)
    .join("");
  assert.deepEqual(readAll("text/event-stream", "anthropic", events, 5), {
    inputTokens: 25,
    cachedInputTokens: 10,
    cacheWriteTokens: 0,
    outputTokens: 15,
  });
});

test("unreadable, missing or oversized usage gives nothing rather than a guess", () => {
  assert.equal(readAll("application/json", "openai", "{not json"), undefined);
  assert.equal(readAll("application/json", "openai", '{"choices":[]}'), undefined);
  assert.equal(readAll("text/html", "openai", "<html></html>"), undefined);
  assert.equal(
    readAll("application/json", "openai", '{"usage":{"prompt_tokens":"7","completion_tokens":2}}'),
    undefined,
  );
  const huge = `{"usage":{"prompt_tokens":1,"completion_tokens":1},"pad":"${"x".repeat(5 * 1024 * 1024)}"}`;
  assert.equal(readAll("application/json", "openai", huge, 64 * 1024), undefined);
});

test("the request is read for its model and output cap without being changed", () => {
  const body = Buffer.from('{"model":"m-1","max_tokens":300,"stream":true,"messages":[]}');
  assert.deepEqual(inspectRequest(body), { model: "m-1", maxOutputTokens: 300 });
  assert.deepEqual(inspectRequest(Buffer.from('{"model":"m-2","max_completion_tokens":50}')), {
    model: "m-2",
    maxOutputTokens: 50,
  });
  assert.deepEqual(inspectRequest(Buffer.from("not json")), { model: null, maxOutputTokens: 0 });
  assert.deepEqual(inspectRequest(Buffer.from('{"model":7,"max_tokens":-5}')), {
    model: null,
    maxOutputTokens: 0,
  });
});

test("the token estimate is a quarter of the request bytes plus the output cap", () => {
  assert.equal(estimateTokens(Buffer.alloc(400), 100), 200);
  assert.equal(estimateTokens(Buffer.alloc(401), 0), 101);
  assert.equal(estimateTokens(Buffer.alloc(0), 0), 0);
});

test("an Anthropic stream that never sends message_delta is not trusted", () => {
  const onlyStart =
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  assert.equal(readAll("text/event-stream", "anthropic", onlyStart), undefined);
});

test("numbers no provider would send are not trusted", () => {
  assert.equal(
    readAll("application/json", "openai", '{"usage":{"prompt_tokens":1e300,"completion_tokens":1}}'),
    undefined,
  );
  assert.deepEqual(inspectRequest(Buffer.from('{"max_tokens":1e300}')), { model: null, maxOutputTokens: 0 });
});

test("a malformed usage chunk does not erase a good one seen earlier", () => {
  const stream =
    'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":"x"}}\n\ndata: [DONE]\n\n';
  assert.equal(readAll("text/event-stream", "openai", stream)?.outputTokens, 2);
});
