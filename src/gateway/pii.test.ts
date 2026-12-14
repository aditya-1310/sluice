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
  unmaskBody,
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
  const out = JSON.parse(unmaskBody(reply, "application/json", mapping).toString());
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

// Before the fix, 100 KB of one letter took about 8 s. Linear code takes tens of milliseconds; the limit
// is generous so a busy CI machine does not fail it, while a return of the backtracking would.
test("no input makes the detectors slow: 200 KB of awkward text in well under two seconds", () => {
  for (const unit of ["a", "a.", "1", "1 ", "a@", "1.", "(1", "+1-", "@a."]) {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const startedAt = performance.now();
    findPii(text, ALL);
    const elapsed = performance.now() - startedAt;
    assert.ok(
      elapsed < 1500,
      `${JSON.stringify(unit)} x ${text.length / unit.length} took ${elapsed.toFixed(0)} ms`,
    );
  }
});

test("detector edge cases found in review", () => {
  assert.deepEqual(kindsIn("My IP is 192.168.1.1."), ["ip:192.168.1.1"]);
  assert.deepEqual(kindsIn("not an ip: 1.2.3.4.5"), []);
  assert.deepEqual(kindsIn("call 555-123-4567 555-987-6543"), ["phone:555-123-4567", "phone:555-987-6543"]);
  assert.deepEqual(kindsIn("desk 555-123-4567 ext. 12, thanks"), ["phone:555-123-4567 ext. 12"]);
  assert.deepEqual(kindsIn("ring 555\u00a0123\u00a04567"), ["phone:555\u00a0123\u00a04567"]);
  assert.deepEqual(kindsIn("full-width \uff15\uff15\uff15-\uff11\uff12\uff13-\uff14\uff15\uff16\uff17"), [
    "phone:\uff15\uff15\uff15-\uff11\uff12\uff13-\uff14\uff15\uff16\uff17",
  ]);
  assert.deepEqual(kindsIn("hidden john\u200b@example.com"), ["email:john\u200b@example.com"]);
  assert.deepEqual(
    kindsIn("19 digits 4111 1111 1111 1111 003"),
    ["card:4111 1111 1111 1111 003"].filter(() => luhn("4111111111111111003")),
  );
  assert.deepEqual(kindsIn("ssn with spaces 123 45 6789"), ["ssn:123 45 6789"]);
});

test("every string in a request is masked except structural fields, so embeddings and tool data are covered", () => {
  const embeddings = JSON.parse(
    maskRequest(Buffer.from('{"model":"e","input":["mail a@x.io","b@x.io"]}'), "openai", ALL).body.toString(),
  );
  assert.deepEqual(embeddings.input, ["mail <EMAIL_1>", "<EMAIL_2>"]);
  const tools = JSON.parse(
    maskRequest(
      Buffer.from(
        JSON.stringify({
          model: "m",
          messages: [
            {
              role: "assistant",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "send", arguments: '{"to":"a@x.io"}' } },
              ],
            },
            { role: "tool", tool_call_id: "call_1", content: "sent to a@x.io" },
            { role: "user", name: "a@x.io", content: "thanks" },
          ],
        }),
      ),
      "openai",
      ALL,
    ).body.toString(),
  );
  assert.equal(tools.messages[0].tool_calls[0].function.arguments, '{"to":"<EMAIL_1>"}');
  assert.equal(tools.messages[0].tool_calls[0].id, "call_1", "ids are structural and never masked");
  assert.equal(tools.messages[1].content, "sent to <EMAIL_1>");
  assert.equal(tools.messages[2].name, "<EMAIL_1>");
  const image = JSON.parse(
    maskRequest(
      Buffer.from(
        JSON.stringify({
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", data: "4111111111111111abcd" } },
                { type: "text", text: "a@x.io" },
              ],
            },
          ],
        }),
      ),
      "anthropic",
      ALL,
    ).body.toString(),
  );
  assert.equal(
    image.messages[0].content[0].source.data,
    "4111111111111111abcd",
    "binary payloads are never touched",
  );
});

test("a request that hides personal data behind a duplicate key is not forwarded as it was", () => {
  const sneaky = Buffer.from(
    '{"messages":[{"role":"user","content":"a@x.io"}],"messages":[{"role":"user","content":"hi"}]}',
  );
  const out = maskRequest(sneaky, "openai", ALL);
  assert.ok(!out.body.toString().includes("a@x.io"), "the shadowed copy is gone");
});

test("a body that is not a JSON object cannot be masked and says so", () => {
  assert.throws(() => maskRequest(Buffer.from("a@x.io is not json"), "openai", ALL), /not a JSON object/);
  assert.throws(() => maskRequest(Buffer.from('["a@x.io"]'), "openai", ALL), /not a JSON object/);
});

test("placeholders the user wrote anywhere in the request are reserved", () => {
  const out = maskRequest(
    Buffer.from(
      JSON.stringify({ metadata: { note: "<EMAIL_1>" }, messages: [{ role: "user", content: "a@x.io" }] }),
    ),
    "openai",
    ALL,
  );
  assert.deepEqual([...out.mapping.keys()], ["<EMAIL_2>"]);
});

test("whole replies: escaped placeholders are restored, and non-JSON replies are not JSON-escaped", () => {
  const mapping = new Map([["<EMAIL_1>", 'a"b@x.io']]);
  const escaped = Buffer.from('{"text":"to \\u003cEMAIL_1\\u003e"}');
  assert.equal(JSON.parse(unmaskBody(escaped, "application/json", mapping).toString()).text, 'to a"b@x.io');
  assert.equal(unmaskBody(Buffer.from("to <EMAIL_1>"), "text/plain", mapping).toString(), 'to a"b@x.io');
});

test("stream: tool-call arguments are unmasked too, escaped for JSON", () => {
  const mapping = new Map([["<EMAIL_1>", "a@x.io"]]);
  const stream = sse([
    {
      id: "c1",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"to":"<EMA' } }] } }],
    },
    {
      id: "c1",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'IL_1>"}' } }] } }],
    },
    "[DONE]",
  ]);
  const u = new SseUnmasker(mapping, "openai");
  const out = u.push(Buffer.from(stream)).toString() + u.end().toString();
  const args = out
    .split("\n\n")
    .filter((b) => b.startsWith("data: {"))
    .map((b) => JSON.parse(b.slice(6)).choices[0].delta.tool_calls?.[0]?.function?.arguments ?? "")
    .join("");
  assert.equal(args, '{"to":"a@x.io"}');
});

test("stream: an unterminated last event is still unmasked, and held text keeps its order and envelope", () => {
  const mapping = new Map([["<EMAIL_1>", "a@x.io"]]);
  const u = new SseUnmasker(mapping, "openai");
  const out =
    u
      .push(
        Buffer.from(
          sse([
            {
              id: "c1",
              object: "chat.completion.chunk",
              model: "m",
              choices: [{ index: 0, delta: { content: "to <EMA" } }],
            },
          ]),
        ),
      )
      .toString() +
    u
      .push(
        Buffer.from(
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "IL_1> ok <EM" }, finish_reason: "stop" }] })}`,
        ),
      )
      .toString() +
    u.end().toString();
  const events = out
    .split("\n\n")
    .filter((b) => b.startsWith("data: {"))
    .map((b) => JSON.parse(b.slice(6)));
  assert.equal(events.map((e) => e.choices[0].delta.content ?? "").join(""), "to a@x.io ok <EM");
  for (const e of events)
    assert.equal(e.id, "c1", "every event, including any extra one, keeps the envelope");
});

test("the one-scan shortcut for clean bodies never misses what scanning each string finds", () => {
  const all: PiiKind[] = ["email", "phone", "card", "ssn", "ip"];
  // An email hidden behind a JSON escape is not in the raw text, so the shortcut must not apply.
  const escaped = Buffer.from('{"messages":[{"role":"user","content":"mail ann\\u0040example.com"}]}');
  assert.equal(maskRequest(escaped, "openai", all).mapping.size, 1);

  const next = mulberry32(11);
  const pieces = [
    "hello",
    "ann@example.com",
    "415-555-0132",
    "4111 1111 1111 1111",
    "10.0.0.1",
    "123",
    "-",
    "@",
    " ",
  ];
  for (let i = 0; i < 500; i++) {
    const strings = Array.from({ length: 3 }, () =>
      Array.from({ length: 4 }, () => pieces[Math.floor(next() * pieces.length)]).join(""),
    );
    const body = Buffer.from(
      JSON.stringify({ model: "m", messages: strings.map((content) => ({ role: "user", content })) }),
    );
    const expected = strings.some((s) => findPii(s, all).length > 0);
    assert.equal(maskRequest(body, "openai", all).mapping.size > 0, expected, strings.join(" | "));
  }
});
