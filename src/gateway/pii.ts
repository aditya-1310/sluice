import { StringDecoder } from "node:string_decoder";
import type { UpstreamName } from "./config.ts";

export const PII_KINDS = ["email", "phone", "card", "ssn", "ip"] as const;
export type PiiKind = (typeof PII_KINDS)[number];

export interface PiiMatch {
  kind: PiiKind;
  start: number;
  end: number;
  value: string;
}

/** Luhn checksum, used by card numbers to catch typing errors. */
export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

const digitsOf = (text: string) => text.replace(/\D/g, "");
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";

/**
 * A copy of the text with look-alike characters made plain, the same length so that positions still
 * line up: non-breaking spaces become spaces, full-width digits and @ become ASCII, and invisible
 * zero-width characters become "-", which every detector accepts as a separator. Matches are found in
 * the copy and their values taken from the original.
 */
function plainCopy(text: string): string {
  return text.replace(/[   ​-‍⁠﻿０-９＠]/g, (c) => {
    const code = c.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) return String.fromCharCode(code - 0xff10 + 48);
    if (code === 0xff20) return "@";
    if (c === " " || c === " " || c === " ") return " ";
    return "-";
  });
}

/**
 * A phone candidate can hold several numbers separated by spaces; this finds the valid ones inside it.
 * A piece found by splitting must look like a phone number on its own (start with "+" or "(", or contain
 * "-", "." or ")"), so that a run of plain digit groups, such as a card number, is not cut into phones.
 */
function phonesWithin(candidate: string, offset: number): { start: number; end: number }[] {
  const count = digitsOf(candidate).length;
  if (count >= 10 && count <= 15) return [{ start: offset, end: offset + candidate.length }];
  const tokens = [...candidate.matchAll(/\S+/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    digits: digitsOf(m[0]).length,
    opens: /^[+(]/.test(m[0]),
    shaped: /[-.)]/.test(m[0]),
  }));
  const found: { start: number; end: number }[] = [];
  let i = 0;
  while (i < tokens.length) {
    let digits = 0;
    let best = -1;
    let shaped = (tokens[i] as { opens: boolean }).opens;
    for (let j = i; j < tokens.length; j++) {
      const token = tokens[j] as { digits: number; opens: boolean; shaped: boolean };
      // A "+" or "(" starts a new number.
      if (j > i && token.opens) break;
      digits += token.digits;
      shaped ||= token.shaped;
      if (digits > 15) break;
      if (digits >= 10 && shaped) best = j;
    }
    if (best < 0) {
      i++;
      continue;
    }
    found.push({
      start: offset + (tokens[i] as { start: number }).start,
      end: offset + (tokens[best] as { end: number }).end,
    });
    i = best + 1;
  }
  return found;
}

/**
 * Detectors, in priority order: when two overlap, the earlier kind wins (a card number is not also a
 * phone number). Every pattern is bounded or anchored so that no input makes it backtrack for long.
 */
const DETECTORS: {
  kind: PiiKind;
  pattern: RegExp;
  spans?: (match: string, start: number) => { start: number; end: number }[];
  valid?: (match: string) => boolean;
}[] = [
  {
    kind: "email",
    // Starts only where a local part can start, and every part is length-limited.
    pattern:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z])/g,
  },
  {
    kind: "card",
    // As cards are written: one run of 13 to 19 digits, groups of four with one separator (up to 19
    // digits), or Amex's 4-6-5.
    pattern:
      /(?<![\d-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,4}(?:\1\d{1,3})?|\d{4}([ -])\d{6}\2\d{4,5})(?![\d-])/g,
    valid: (match) => luhn(digitsOf(match)),
  },
  {
    kind: "ssn",
    pattern: /(?<![\d-])\d{3}([ -])\d{2}\1\d{4}(?![\d-])/g,
    // Area 000, 666 and 900-999, group 00 and serial 0000 are never issued.
    valid: (match) => {
      const [area, group, serial] = match.split(/[ -]/) as [string, string, string];
      return area !== "000" && area !== "666" && area[0] !== "9" && group !== "00" && serial !== "0000";
    },
  },
  { kind: "ip", pattern: new RegExp(`(?<!\\d\\.?)${OCTET}(?:\\.${OCTET}){3}(?!\\.?\\d)`, "g") },
  {
    kind: "phone",
    pattern: /(?<![\w+])\+?\(?\d[\d ().-]{6,}\d(?:\s*(?:x|ext\.?)\s*\d{1,6})?(?!\w)/g,
    // 10 to 15 digits: long enough not to be a year or an order number, short enough not to be a card.
    spans: phonesWithin,
  },
];

/** Personal data in `text`, of the given kinds, in order of position and never overlapping. */
export function findPii(text: string, kinds: readonly PiiKind[]): PiiMatch[] {
  const plain = plainCopy(text);
  const accepted: PiiMatch[] = [];
  for (const { kind, pattern, spans, valid } of DETECTORS) {
    if (!kinds.includes(kind)) continue;
    for (const m of plain.matchAll(pattern)) {
      if (valid !== undefined && !valid(m[0])) continue;
      const found = spans ? spans(m[0], m.index) : [{ start: m.index, end: m.index + m[0].length }];
      for (const { start, end } of found) {
        if (accepted.some((a) => start < a.end && a.start < end)) continue;
        accepted.push({ kind, start, end, value: text.slice(start, end) });
      }
    }
  }
  return accepted.sort((a, b) => a.start - b.start);
}

const PLACEHOLDER = /<([A-Z]+)_(\d+)>/g;

/**
 * Replaces personal data with placeholders for one request (docs/adr/0007-pii-masking.md). The same
 * value always gets the same placeholder; numbers that already appear as placeholders anywhere in the
 * request are never used, so text the user wrote is never "unmasked".
 */
export class Masker {
  readonly #kinds: readonly PiiKind[];
  readonly #byValue = new Map<string, string>();
  readonly #mapping = new Map<string, string>();
  readonly #taken = new Set<string>();
  readonly #next = new Map<string, number>();

  constructor(kinds: readonly PiiKind[], originalText = "") {
    this.#kinds = kinds;
    for (const m of originalText.matchAll(PLACEHOLDER)) this.#taken.add(m[0]);
  }

  mask(text: string): string {
    let out = "";
    let last = 0;
    for (const { kind, start, end, value } of findPii(text, this.#kinds)) {
      out += text.slice(last, start) + this.#placeholderFor(kind, value);
      last = end;
    }
    return out + text.slice(last);
  }

  #placeholderFor(kind: PiiKind, value: string): string {
    const identity = `${kind}\0${value}`;
    const existing = this.#byValue.get(identity);
    if (existing !== undefined) return existing;
    const label = kind.toUpperCase();
    let n = this.#next.get(label) ?? 1;
    while (this.#taken.has(`<${label}_${n}>`)) n++;
    const placeholder = `<${label}_${n}>`;
    this.#next.set(label, n + 1);
    this.#byValue.set(identity, placeholder);
    this.#mapping.set(placeholder, value);
    return placeholder;
  }

  /** Placeholder to original value, in order of first use. */
  mapping(): ReadonlyMap<string, string> {
    return this.#mapping;
  }
}

/** Puts the original values back. Only placeholders in the mapping are touched. */
export function unmaskText(text: string, mapping: ReadonlyMap<string, string>): string {
  if (mapping.size === 0) return text;
  return text.replace(PLACEHOLDER, (placeholder) => mapping.get(placeholder) ?? placeholder);
}

/** The same mapping with each value escaped as it must appear inside a JSON string. */
const jsonEscaped = (mapping: ReadonlyMap<string, string>) =>
  new Map([...mapping].map(([key, value]) => [key, JSON.stringify(value).slice(1, -1)]));

/**
 * Unmasks text that arrives in pieces. A placeholder may be split between pieces (`<EMA`, `IL_1>`), so a
 * tail that could still become a placeholder is held back until the next piece shows whether it does.
 */
export class StreamUnmasker {
  readonly #mapping: ReadonlyMap<string, string>;
  #held = "";

  constructor(mapping: ReadonlyMap<string, string>) {
    this.#mapping = mapping;
  }

  push(text: string): string {
    const buffer = this.#held + text;
    // A placeholder has one "<", at its start, so only the text from the last "<" can be an unfinished one.
    const lastOpen = buffer.lastIndexOf("<");
    if (lastOpen >= 0) {
      const tail = buffer.slice(lastOpen);
      const unfinished = [...this.#mapping.keys()].some(
        (key) => key.length > tail.length && key.startsWith(tail),
      );
      if (unfinished) {
        this.#held = tail;
        return unmaskText(buffer.slice(0, lastOpen), this.#mapping);
      }
    }
    this.#held = "";
    return unmaskText(buffer, this.#mapping);
  }

  /** Whatever is still held back, at the end of the stream. */
  flush(): string {
    const rest = this.#held;
    this.#held = "";
    return rest;
  }
}

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

/**
 * Fields whose strings are structure, not content: identifiers, roles, model names, and binary
 * payloads (base64 images and files, URLs) that masking would corrupt.
 */
const STRUCTURAL_KEYS = new Set([
  "model",
  "role",
  "type",
  "id",
  "tool_call_id",
  "tool_use_id",
  "media_type",
  "url",
  "data",
  "detail",
  "format",
  "encoding_format",
]);

/** Visits every string in a JSON value, replacing it with what `edit` returns. */
function editStrings(value: unknown, edit: (text: string) => string, skipStructural: boolean): unknown {
  if (typeof value === "string") return edit(value);
  if (Array.isArray(value)) return value.map((item) => editStrings(item, edit, skipStructural));
  const object = asJson(value);
  if (object === undefined) return value;
  for (const [key, item] of Object.entries(object)) {
    if (skipStructural && STRUCTURAL_KEYS.has(key)) continue;
    object[key] = editStrings(item, edit, skipStructural);
  }
  return object;
}

/**
 * Masks every content string in a request, which covers chat messages, system prompts, embeddings
 * input, tool calls and tool results alike. Structural fields are left alone. A request with nothing to
 * mask is returned as the very same buffer, so it is still forwarded byte for byte.
 * Throws when the body is not a JSON object: what cannot be read cannot be checked, so it is refused.
 */
export function maskRequest(
  body: Buffer,
  _surface: UpstreamName,
  kinds: readonly PiiKind[],
): { body: Buffer; mapping: ReadonlyMap<string, string> } {
  const unchanged = { body, mapping: new Map<string, string>() };
  if (kinds.length === 0) return unchanged;
  const raw = body.toString("utf8");
  let request: Json | undefined;
  try {
    request = asJson(JSON.parse(raw));
  } catch {
    request = undefined;
  }
  if (request === undefined) {
    throw new Error("request body is not a JSON object, so it cannot be checked for personal data");
  }
  // Without a backslash the body has no JSON escapes, so every string in it appears in the raw text
  // exactly as parsed, and no detector can match across the quotes that end a string. Nothing found in
  // the raw text then means nothing in any string either: one scan instead of two.
  if (!raw.includes("\\") && findPii(raw, kinds).length === 0) return unchanged;

  const allText: string[] = [];
  editStrings(
    request,
    (text) => {
      allText.push(text);
      return text;
    },
    false,
  );
  const masker = new Masker(kinds, allText.join("\n"));
  editStrings(request, (text) => masker.mask(text), true);
  // Nothing found in the parsed request and nothing in the raw bytes either: forward it unchanged. The raw
  // bytes can hold what parsing dropped, such as a duplicate key hiding a second copy of a field; such a
  // body is rewritten from its parsed form, which no longer contains the hidden copy.
  if (masker.mapping().size === 0 && findPii(raw, kinds).length === 0) return unchanged;
  return { body: Buffer.from(JSON.stringify(request)), mapping: masker.mapping() };
}

/**
 * Unmasks a whole reply. A JSON reply is parsed and every string unmasked, which also covers escaped
 * forms such as <EMAIL_1>; any other reply has its text unmasked as it is.
 */
export function unmaskBody(body: Buffer, contentType: string, mapping: ReadonlyMap<string, string>): Buffer {
  if (mapping.size === 0) return body;
  const text = body.toString("utf8");
  if (contentType.toLowerCase().includes("json")) {
    try {
      return Buffer.from(JSON.stringify(editStrings(JSON.parse(text), (s) => unmaskText(s, mapping), false)));
    } catch {
      return Buffer.from(unmaskText(text, jsonEscaped(mapping)));
    }
  }
  return Buffer.from(unmaskText(text, mapping));
}

/**
 * Unmasks a streamed reply event by event: content text and tool-call arguments (which are JSON text, so
 * their values are JSON-escaped). Text held back at the end of a choice or block is put into the
 * finishing event or sent in one extra event of the same shape just before the reply ends.
 */
export class SseUnmasker {
  readonly #mapping: ReadonlyMap<string, string>;
  readonly #escaped: ReadonlyMap<string, string>;
  readonly #surface: UpstreamName;
  readonly #decoder = new StringDecoder("utf8");
  /** Keyed by what is being unmasked: "c:<choice>", "t:<choice>:<tool>", "b:<block>". */
  readonly #unmaskers = new Map<string, { unmasker: StreamUnmasker; json: boolean }>();
  /** Top-level fields of the last OpenAI chunk (id, model, ...), copied onto any extra event. */
  #envelope: Json = {};
  #pending = "";

  constructor(mapping: ReadonlyMap<string, string>, surface: UpstreamName) {
    this.#mapping = mapping;
    this.#escaped = jsonEscaped(mapping);
    this.#surface = surface;
  }

  #push(key: string, text: string, json: boolean): string {
    let entry = this.#unmaskers.get(key);
    if (entry === undefined) {
      entry = { unmasker: new StreamUnmasker(json ? this.#escaped : this.#mapping), json };
      this.#unmaskers.set(key, entry);
    }
    return entry.unmasker.push(text);
  }

  #held(key: string): string {
    return this.#unmaskers.get(key)?.unmasker.flush() ?? "";
  }

  /** An extra event for text held under `key`, or "" if nothing is held. */
  #flushEvent(key: string): string {
    const entry = this.#unmaskers.get(key);
    const held = this.#held(key);
    if (entry === undefined || held === "") return "";
    const [kind, a, b] = key.split(":") as [string, string, string | undefined];
    let event: Json;
    if (this.#surface === "openai") {
      const delta =
        kind === "t"
          ? { tool_calls: [{ index: Number(b), function: { arguments: held } }] }
          : { content: held };
      event = { ...this.#envelope, choices: [{ index: Number(a), delta }] };
    } else {
      const delta = entry.json
        ? { type: "input_json_delta", partial_json: held }
        : { type: "text_delta", text: held };
      event = { type: "content_block_delta", index: Number(a), delta };
    }
    return `data: ${JSON.stringify(event)}\n\n`;
  }

  #flushMatching(prefix: string): string {
    return [...this.#unmaskers.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => this.#flushEvent(key))
      .join("");
  }

  #rewriteOpenai(event: Json): string {
    const { choices, usage: _usage, ...envelope } = event;
    if (Object.keys(envelope).length > 0) this.#envelope = envelope;
    if (!Array.isArray(choices)) return "";
    let before = "";
    for (const choice of choices) {
      const c = asJson(choice);
      if (c === undefined) continue;
      const index = typeof c.index === "number" ? c.index : 0;
      const delta = asJson(c.delta);
      if (delta !== undefined && typeof delta.content === "string") {
        delta.content = this.#push(`c:${index}`, delta.content, false);
      }
      if (delta !== undefined && Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const tool = asJson(call);
          const fn = asJson(tool?.function);
          const toolIndex = typeof tool?.index === "number" ? tool.index : 0;
          if (fn !== undefined && typeof fn.arguments === "string") {
            fn.arguments = this.#push(`t:${index}:${toolIndex}`, fn.arguments, true);
          }
        }
      }
      if (c.finish_reason !== undefined && c.finish_reason !== null) {
        // Held text goes into this finishing event itself, after its own text, so the order is kept.
        const held = this.#held(`c:${index}`);
        if (held !== "") {
          const target = delta ?? {};
          target.content = (typeof target.content === "string" ? target.content : "") + held;
          c.delta = target;
        }
        before += this.#flushMatching(`t:${index}:`);
      }
    }
    return before;
  }

  #rewriteAnthropic(event: Json): string {
    const index = typeof event.index === "number" ? event.index : 0;
    const delta = asJson(event.delta);
    if (
      event.type === "content_block_delta" &&
      delta?.type === "text_delta" &&
      typeof delta.text === "string"
    ) {
      delta.text = this.#push(`b:${index}`, delta.text, false);
    } else if (
      event.type === "content_block_delta" &&
      delta?.type === "input_json_delta" &&
      typeof delta.partial_json === "string"
    ) {
      delta.partial_json = this.#push(`b:${index}`, delta.partial_json, true);
    } else if (event.type === "content_block_stop") {
      return this.#flushEvent(`b:${index}`);
    } else if (event.type === "message_stop") {
      return this.#flushMatching("");
    }
    return "";
  }

  #rewrite(block: string): string {
    const lines = block.split(/\r?\n/);
    const dataAt = lines.findIndex((line) => line.startsWith("data:"));
    if (dataAt < 0) return `${block}\n\n`;
    const data = (lines[dataAt] as string).replace(/^data: ?/, "");
    if (data === "[DONE]") return `${this.#flushMatching("")}${block}\n\n`;
    let event: Json | undefined;
    try {
      event = asJson(JSON.parse(data));
    } catch {
      return `${block}\n\n`;
    }
    if (event === undefined) return `${block}\n\n`;
    const before = this.#surface === "openai" ? this.#rewriteOpenai(event) : this.#rewriteAnthropic(event);
    lines[dataAt] = `data: ${JSON.stringify(event)}`;
    return `${before}${lines.join("\n")}\n\n`;
  }

  push(chunk: Buffer): Buffer {
    this.#pending += this.#decoder.write(chunk);
    let out = "";
    for (
      let match = /\r?\n\r?\n/.exec(this.#pending);
      match !== null;
      match = /\r?\n\r?\n/.exec(this.#pending)
    ) {
      out += this.#rewrite(this.#pending.slice(0, match.index));
      this.#pending = this.#pending.slice(match.index + match[0].length);
    }
    return Buffer.from(out);
  }

  /** The end of the reply: an unterminated last event is still rewritten, then anything still held is sent. */
  end(): Buffer {
    const rest = (this.#pending + this.#decoder.end()).trim();
    this.#pending = "";
    const last = rest === "" ? "" : this.#rewrite(rest);
    return Buffer.from(last + this.#flushMatching(""));
  }
}
