import assert from "node:assert/strict";
import { test } from "node:test";
import { SseParser } from "./parser.ts";

function feedAll(chunks: (string | Uint8Array)[]): string[] {
  const parser = new SseParser();
  return chunks.flatMap((c) => parser.push(c));
}

test("parses events separated by a blank line", () => {
  assert.deepEqual(feedAll(['data: {"a":1}\n\ndata: [DONE]\n\n']), ['{"a":1}', "[DONE]"]);
});

test("accepts CRLF line endings and a missing space after the colon", () => {
  assert.deepEqual(feedAll(["data:one\r\n\r\ndata: two\r\n\r\n"]), ["one", "two"]);
});

test("joins multi-line data with a newline", () => {
  assert.deepEqual(feedAll(["data: line1\ndata: line2\n\n"]), ["line1\nline2"]);
});

test("ignores comments and fields other than data", () => {
  assert.deepEqual(feedAll([": keep-alive\n\nevent: message\nid: 7\ndata: x\n\n"]), ["x"]);
});

test("does not emit an event until its blank line arrives", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push("data: partial\n"), []);
  assert.deepEqual(parser.push("\n"), ["partial"]);
});

test("gives the same result one byte at a time as in one piece", () => {
  const stream = 'data: {"t":"hello"}\r\n\r\n: ping\n\ndata: a\ndata: b\n\ndata: [DONE]\n\n';
  const whole = feedAll([stream]);
  const bytes = Buffer.from(stream);
  const oneByOne = feedAll(Array.from(bytes, (b) => Uint8Array.of(b)));
  assert.deepEqual(oneByOne, whole);
  assert.deepEqual(whole, ['{"t":"hello"}', "a\nb", "[DONE]"]);
});

test("keeps a multi-byte character intact when a chunk boundary splits it", () => {
  const bytes = Buffer.from("data: café \u{1F600}\n\n");
  for (let cut = 1; cut < bytes.length; cut++) {
    assert.deepEqual(
      feedAll([bytes.subarray(0, cut), bytes.subarray(cut)]),
      ["café \u{1F600}"],
      `cut at ${cut}`,
    );
  }
});

test("a bare data line with no colon is an empty data value", () => {
  assert.deepEqual(feedAll(["data\n\n"]), [""]);
});
