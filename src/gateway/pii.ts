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
 * Detectors, in priority order: when two overlap, the earlier kind wins (a card number is not also a
 * phone number). Each has a pattern and, where the pattern alone is too loose, a check on the match.
 */
const DETECTORS: { kind: PiiKind; pattern: RegExp; valid?: (match: string) => boolean }[] = [
  { kind: "email", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  {
    kind: "card",
    // As cards are written: one run of 13 to 19 digits, or groups of four (Amex: 4-6-5) with one separator.
    pattern: /(?<![\d-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{4,5})(?![\d-])/g,
    valid: (match) => luhn(digitsOf(match)),
  },
  {
    kind: "ssn",
    pattern: /(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/g,
    // Area 000, 666 and 900-999, group 00 and serial 0000 are never issued.
    valid: (match) => {
      const [area, group, serial] = match.split("-") as [string, string, string];
      return area !== "000" && area !== "666" && area[0] !== "9" && group !== "00" && serial !== "0000";
    },
  },
  { kind: "ip", pattern: new RegExp(`(?<![\\d.])${OCTET}(?:\\.${OCTET}){3}(?![\\d.])`, "g") },
  {
    kind: "phone",
    pattern: /(?<![\w+])\+?\(?\d[\d ().-]{6,}\d(?![\w])/g,
    // 10 to 15 digits: long enough not to be a year or an order number, short enough not to be a card.
    valid: (match) => {
      const n = digitsOf(match).length;
      return n >= 10 && n <= 15;
    },
  },
];

/** Personal data in `text`, of the given kinds, in order of position and never overlapping. */
export function findPii(text: string, kinds: readonly PiiKind[]): PiiMatch[] {
  const accepted: PiiMatch[] = [];
  for (const { kind, pattern, valid } of DETECTORS) {
    if (!kinds.includes(kind)) continue;
    for (const m of text.matchAll(pattern)) {
      const value = m[0];
      const start = m.index;
      const end = start + value.length;
      if (valid !== undefined && !valid(value)) continue;
      if (accepted.some((a) => start < a.end && a.start < end)) continue;
      accepted.push({ kind, start, end, value });
    }
  }
  return accepted.sort((a, b) => a.start - b.start);
}

const PLACEHOLDER = /<([A-Z]+)_(\d+)>/g;

/**
 * Replaces personal data with placeholders for one request (docs/adr/0007-pii-masking.md). The same
 * value always gets the same placeholder; numbers that already appear as placeholders in the original
 * text are never used, so text the user wrote is never "unmasked".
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
      out += text.slice(last, start) + this.#placeholderFor(kind, `${kind}\0${value}`, value);
      last = end;
    }
    return out + text.slice(last);
  }

  #placeholderFor(kind: PiiKind, identity: string, value: string): string {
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

/** Calls `edit` on every piece of conversation text in a request: message text and the system prompt. */
function forEachText(request: Json, surface: UpstreamName, edit: (text: string) => string): void {
  const editContent = (holder: Json, field: string) => {
    const content = holder[field];
    if (typeof content === "string") {
      holder[field] = edit(content);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const part of content) {
      const p = asJson(part);
      if (p?.type === "text" && typeof p.text === "string") p.text = edit(p.text);
    }
  };
  if (surface === "anthropic") editContent(request, "system");
  if (Array.isArray(request.messages)) {
    for (const message of request.messages) {
      const m = asJson(message);
      if (m !== undefined) editContent(m, "content");
    }
  }
}

/**
 * Masks the conversation text of a request. A request with nothing to mask is returned as the very same
 * buffer, so it is still forwarded byte for byte; only a request that contained personal data is rewritten.
 */
export function maskRequest(
  body: Buffer,
  surface: UpstreamName,
  kinds: readonly PiiKind[],
): { body: Buffer; mapping: ReadonlyMap<string, string> } {
  const none = { body, mapping: new Map<string, string>() };
  if (kinds.length === 0) return none;
  let request: Json | undefined;
  try {
    request = asJson(JSON.parse(body.toString("utf8")));
  } catch {
    return none;
  }
  if (request === undefined) return none;
  const texts: string[] = [];
  forEachText(request, surface, (text) => {
    texts.push(text);
    return text;
  });
  const masker = new Masker(kinds, texts.join("\n"));
  forEachText(request, surface, (text) => masker.mask(text));
  if (masker.mapping().size === 0) return none;
  return { body: Buffer.from(JSON.stringify(request)), mapping: masker.mapping() };
}

/** Unmasks a whole JSON reply. Values are escaped as they must be inside a JSON string. */
export function unmaskJson(body: Buffer, mapping: ReadonlyMap<string, string>): Buffer {
  const escaped = new Map([...mapping].map(([key, value]) => [key, JSON.stringify(value).slice(1, -1)]));
  return Buffer.from(unmaskText(body.toString("utf8"), escaped));
}

/**
 * Unmasks a streamed reply event by event. Only the text inside each event's content field changes; text
 * held back at the end of a reply is sent in an extra event of the same kind just before the reply ends.
 */
export class SseUnmasker {
  readonly #mapping: ReadonlyMap<string, string>;
  readonly #surface: UpstreamName;
  readonly #decoder = new StringDecoder("utf8");
  readonly #unmaskers = new Map<number, StreamUnmasker>();
  #pending = "";

  constructor(mapping: ReadonlyMap<string, string>, surface: UpstreamName) {
    this.#mapping = mapping;
    this.#surface = surface;
  }

  #unmasker(index: number): StreamUnmasker {
    let u = this.#unmaskers.get(index);
    if (u === undefined) {
      u = new StreamUnmasker(this.#mapping);
      this.#unmaskers.set(index, u);
    }
    return u;
  }

  /** The extra event carrying text held back for one choice or content block, or "" if none is held. */
  #flushEvent(index: number): string {
    const held = this.#unmaskers.get(index)?.flush() ?? "";
    if (held === "") return "";
    const event =
      this.#surface === "openai"
        ? { choices: [{ index, delta: { content: held } }] }
        : { type: "content_block_delta", index, delta: { type: "text_delta", text: held } };
    return `data: ${JSON.stringify(event)}\n\n`;
  }

  #flushAll(): string {
    return [...this.#unmaskers.keys()].map((index) => this.#flushEvent(index)).join("");
  }

  #rewrite(block: string): string {
    const lines = block.split(/\r?\n/);
    const dataAt = lines.findIndex((line) => line.startsWith("data:"));
    if (dataAt < 0) return `${block}\n\n`;
    const data = (lines[dataAt] as string).replace(/^data: ?/, "");
    if (data === "[DONE]") return `${this.#flushAll()}${block}\n\n`;
    let event: Json | undefined;
    try {
      event = asJson(JSON.parse(data));
    } catch {
      return `${block}\n\n`;
    }
    if (event === undefined) return `${block}\n\n`;

    let before = "";
    if (this.#surface === "openai" && Array.isArray(event.choices)) {
      for (const choice of event.choices) {
        const c = asJson(choice);
        const index = typeof c?.index === "number" ? c.index : 0;
        const delta = asJson(c?.delta);
        if (delta !== undefined && typeof delta.content === "string") {
          delta.content = this.#unmasker(index).push(delta.content);
        }
        if (c?.finish_reason !== undefined && c.finish_reason !== null) before += this.#flushEvent(index);
      }
    } else if (this.#surface === "anthropic") {
      const index = typeof event.index === "number" ? event.index : 0;
      const delta = asJson(event.delta);
      if (
        event.type === "content_block_delta" &&
        delta?.type === "text_delta" &&
        typeof delta.text === "string"
      ) {
        delta.text = this.#unmasker(index).push(delta.text);
      } else if (event.type === "content_block_stop") {
        before = this.#flushEvent(index);
      } else if (event.type === "message_stop") {
        before = this.#flushAll();
      }
    }
    lines[dataAt] = `data: ${JSON.stringify(event)}`;
    return `${before}${lines.join("\n")}\n\n`;
  }

  push(chunk: Buffer): Buffer {
    this.#pending += this.#decoder.write(chunk);
    let out = "";
    for (let end = this.#pending.search(/\r?\n\r?\n/); end >= 0; end = this.#pending.search(/\r?\n\r?\n/)) {
      const separator = /\r?\n\r?\n/.exec(this.#pending.slice(end)) as RegExpExecArray;
      out += this.#rewrite(this.#pending.slice(0, end));
      this.#pending = this.#pending.slice(end + separator[0].length);
    }
    return Buffer.from(out);
  }

  /** The end of the reply: anything unfinished is passed on, after any held-back text. */
  end(): Buffer {
    const rest = this.#pending + this.#decoder.end();
    this.#pending = "";
    return Buffer.from(this.#flushAll() + rest);
  }
}
