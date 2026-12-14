import assert from "node:assert/strict";
import { test } from "node:test";
import { mulberry32 } from "../stats/rng.ts";
import {
  findPii,
  luhn,
  Masker,
  maskRequest,
  type PiiKind,
  SseUnmasker,
  StreamUnmasker,
  unmaskJson,
  unmaskText,
} from "./pii.ts";

const ALL: PiiKind[] = ["email", "phone", "card", "ssn", "ip"];
const kindsIn = (text: string) => findPii(text, ALL).map((f) => `${f.kind}:${f.value}`);

test("Luhn check", () => {
  assert.equal(luhn("4111111111111111"), true);
  assert.equal(luhn("4111111111111112"), false);
  assert.equal(luhn("378282246310005"), true);
});

test("each detector finds what it should and leaves look-alikes alone", () => {
  assert.deepEqual(kindsIn("mail a.b+tag@mail.example.co.uk now"), ["email:a.b+tag@mail.example.co.uk"]);
  assert.deepEqual(kindsIn("call +1 415-555-0132 or (415) 555-0132"), [
    "phone:+1 415-555-0132",
    "phone:(415) 555-0132",
  ]);
  assert.deepEqual(kindsIn("card 4111 1111 1111 1111 ok"), ["card:4111 1111 1111 1111"]);
  assert.deepEqual(
    kindsIn("card 4111 1111 1111 1112 is not a card"),
    [],
    "fails Luhn, and too long for a phone",
  );
  assert.deepEqual(kindsIn("ssn 123-45-6789"), ["ssn:123-45-6789"]);
  assert.deepEqual(kindsIn("not ssn 000-12-3456 666-12-3456 900-12-3456 123-00-4567"), []);
  assert.deepEqual(kindsIn("host 192.168.1.10 but not 999.1.1.1"), ["ip:192.168.1.10"]);
  assert.deepEqual(kindsIn("order 12345, year 2026, version 1.2"), []);
});

test("only the chosen kinds are looked for", () => {
  assert.deepEqual(
    findPii("a@b.co 192.168.0.1", ["ip"]).map((f) => f.kind),
    ["ip"],
  );
});

test("placeholders are numbered by first appearance and reused for the same value", () => {
  const masker = new Masker(ALL);
  const masked = masker.mask("Write to a@x.io and b@x.io, then a@x.io again. Call +44 20 7946 0958.");
  assert.equal(masked, "Write to <EMAIL_1> and <EMAIL_2>, then <EMAIL_1> again. Call <PHONE_1>.");
  assert.deepEqual(
    [...masker.mapping()],
    [
      ["<EMAIL_1>", "a@x.io"],
      ["<EMAIL_2>", "b@x.io"],
      ["<PHONE_1>", "+44 20 7946 0958"],
    ],
  );
});

test("placeholder numbers the user already wrote are skipped, so their text is never unmasked", () => {
  const original = "My template says <EMAIL_1>; my address is me@x.io";
  const masker = new Masker(ALL, original);
  const masked = masker.mask(original);
  assert.equal(masked, "My template says <EMAIL_1>; my address is <EMAIL_2>");
  assert.equal(unmaskText(masked, masker.mapping()), original);
});

test("mask then unmask gives back the original text, for random text with personal data mixed in", () => {
  const next = mulberry32(7);
  const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)] as T;
  const pieces = [
    "hello",
    "<",
    ">",
    "_",
    "EMAIL",
    "1",
    " ",
    "\n",
    "x@y.io",
    "+1 212-555-0187",
    "4111 1111 1111 1111",
    "123-45-6789",
    "10.0.0.1",
    "é",
    "😀",
  ];
  for (let round = 0; round < 300; round++) {
    const text = Array.from({ length: 30 }, () => pick(pieces)).join(pick(["", " "]));
    const masker = new Masker(ALL, text);
    const masked = masker.mask(text);
    assert.equal(unmaskText(masked, masker.mapping()), text, JSON.stringify(text));
  }
});

test("the stream unmasker gives the same result wherever the text is split", () => {
  const mapping = new Map([
    ["<EMAIL_1>", "ann@x.io"],
    ["<PHONE_12>", "+1 212-555-0187"],
  ]);
  const reply = "Mail <EMAIL_1> or ring <PHONE_12>. Not <EMAIL_9> or <tag> or <EMAIL_1";
  const expected = "Mail ann@x.io or ring +1 212-555-0187. Not <EMAIL_9> or <tag> or <EMAIL_1";
  for (let a = 0; a <= reply.length; a++) {
    for (let b = a; b <= reply.length; b += 3) {
      const u = new StreamUnmasker(mapping);
      const out = u.push(reply.slice(0, a)) + u.push(reply.slice(a, b)) + u.push(reply.slice(b)) + u.flush();
      assert.equal(out, expected, `split at ${a}, ${b}`);
    }
  }
});

test("a request with nothing to mask comes back as the very same bytes", () => {
  const body = Buffer.from('{ "model":"m",\n "messages":[{"role":"user","content":"hello there"}] }');
  const result = maskRequest(body, "openai", ALL);
  assert.equal(result.body, body);
  assert.equal(result.mapping.size, 0);
});

test("OpenAI request: message text is masked, string or parts, and nothing else", () => {
  const body = Buffer.from(
    JSON.stringify({
      model: "model-10.0.0.1",
      messages: [
        { role: "system", content: "Support desk for a@x.io" },
        { role: "user", content: [{ type: "text", text: "I am b@x.io, card 4111 1111 1111 1111" }] },
      ],
    }),
  );
  const { body: masked, mapping } = maskRequest(body, "openai", ALL);
  const sent = JSON.parse(masked.toString());
  assert.equal(sent.model, "model-10.0.0.1", "other fields are never touched");
  assert.equal(sent.messages[0].content, "Support desk for <EMAIL_1>");
  assert.equal(sent.messages[1].content[0].text, "I am <EMAIL_2>, card <CARD_1>");
  assert.equal(mapping.get("<CARD_1>"), "4111 1111 1111 1111");
  assert.deepEqual(maskRequest(body, "openai", ALL).body, masked, "the same request masks to the same bytes");
});

test("Anthropic request: the system field and text blocks are masked", () => {
  const body = Buffer.from(
    JSON.stringify({
      model: "m",
      system: [{ type: "text", text: "Agent for a@x.io" }],
      messages: [{ role: "user", content: [{ type: "text", text: "call me on +1 212-555-0187" }] }],
    }),
  );
  const sent = JSON.parse(maskRequest(body, "anthropic", ALL).body.toString());
  assert.equal(sent.system[0].text, "Agent for <EMAIL_1>");
  assert.equal(sent.messages[0].content[0].text, "call me on <PHONE_1>");
});

test("a whole JSON reply is unmasked with the values escaped for JSON", () => {
  const mapping = new Map([["<EMAIL_1>", 'odd"name\\@x.io']]);
  const reply = Buffer.from(JSON.stringify({ choices: [{ message: { content: "Sent to <EMAIL_1>." } }] }));
  const out = JSON.parse(unmaskJson(reply, mapping).toString());
  assert.equal(out.choices[0].message.content, 'Sent to odd"name\\@x.io.');
});

function sse(events: unknown[]) {
  return events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
}
function textOf(stream: string, surface: "openai" | "anthropic") {
  return stream
    .split("\n\n")
    .filter((block) => block.startsWith("data: ") && !block.includes("[DONE]"))
    .map((block) => JSON.parse(block.slice(6)))
    .map((e) => (surface === "openai" ? (e.choices?.[0]?.delta?.content ?? "") : (e.delta?.text ?? "")))
    .join("");
}

test("an OpenAI stream is unmasked even when a placeholder is split across events and bytes", () => {
  const mapping = new Map([["<EMAIL_1>", "ann@x.io"]]);
  const stream = sse([
    { choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
    { choices: [{ index: 0, delta: { content: "Write to <EMA" } }] },
    { choices: [{ index: 0, delta: { content: "IL_1> today. <EM" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ]);
  const bytes = Buffer.from(stream);
  for (const size of [1, 5, 17, bytes.length]) {
    const u = new SseUnmasker(mapping, "openai");
    let out = "";
    for (let i = 0; i < bytes.length; i += size) out += u.push(bytes.subarray(i, i + size)).toString();
    out += u.end().toString();
    assert.equal(textOf(out, "openai"), "Write to ann@x.io today. <EM", `chunk size ${size}`);
    assert.ok(out.trimEnd().endsWith("data: [DONE]"), "the stream still ends with [DONE]");
  }
});

test("an Anthropic stream is unmasked in its text deltas", () => {
  const mapping = new Map([["<PHONE_1>", "+1 212-555-0187"]]);
  const stream = sse([
    { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ring <PHO" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "NE_1>." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_stop" },
  ]);
  const u = new SseUnmasker(mapping, "anthropic");
  const out = u.push(Buffer.from(stream)).toString() + u.end().toString();
  assert.equal(textOf(out, "anthropic"), "Ring +1 212-555-0187.");
});
