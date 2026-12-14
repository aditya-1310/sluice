import { createHash } from "node:crypto";
import type { UpstreamName } from "./config.ts";
import type { Usage } from "./usage.ts";

/** A reply as stored: the exact bytes the provider sent, replayed unchanged. */
export interface CachedReply {
  body: Buffer;
  contentType: string;
  /** What the original reply cost, so the ledger can show what a hit saved. */
  usage: Usage | undefined;
}

interface StoredReply extends CachedReply {
  storedAt: number;
}

/**
 * Stored replies, bounded by total size and by age. A Map keeps insertion order, so moving an
 * entry to the end on every read makes the first entry always the least recently used.
 */
export class ReplyStore {
  readonly #maxBytes: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, StoredReply>();
  #bytes = 0;

  constructor(settings: { maxBytes: number; ttlMs: number }, now: () => number = () => performance.now()) {
    this.#maxBytes = settings.maxBytes;
    this.#ttlMs = settings.ttlMs;
    this.#now = now;
  }

  get(key: string): CachedReply | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#entries.delete(key);
    if (this.#now() - entry.storedAt >= this.#ttlMs) {
      this.#bytes -= entry.body.length;
      return undefined;
    }
    this.#entries.set(key, entry);
    return entry;
  }

  set(key: string, reply: CachedReply): void {
    if (reply.body.length > this.#maxBytes) return;
    const previous = this.#entries.get(key);
    if (previous !== undefined) {
      this.#entries.delete(key);
      this.#bytes -= previous.body.length;
    }
    this.#entries.set(key, { ...reply, storedAt: this.#now() });
    this.#bytes += reply.body.length;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= this.#maxBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.body.length;
    }
  }

  size(): number {
    return this.#entries.size;
  }

  bytes(): number {
    return this.#bytes;
  }
}

function normalise(vector: readonly number[]): Float32Array | undefined {
  let norm = 0;
  for (const x of vector) norm += x * x;
  norm = Math.sqrt(norm);
  if (!(norm > 0) || !Number.isFinite(norm)) return undefined;
  return Float32Array.from(vector, (x) => x / norm);
}

/** Float32 storage loses a little precision; a perfect match must still reach a threshold of 1. */
const SIMILARITY_SLACK = 1e-6;

/**
 * Embeddings of stored prompts, searched by brute force: one dot product per stored vector.
 * Vectors are normalised when added, so a dot product is the cosine similarity. Holds at most
 * `capacity` vectors and overwrites the oldest when full; adding a key again replaces its vector.
 * All vectors sit back to back in one typed array, grown by doubling, so a search reads memory in
 * order. The first vector fixes the length; a vector of another length is neither stored nor compared.
 */
export class VectorIndex {
  readonly #capacity: number;
  #data = new Float32Array(0);
  #dimensions = 0;
  #count = 0;
  readonly #keys: string[] = [];
  readonly #slotOf = new Map<string, number>();
  #next = 0;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  /** Makes room for at least `slots` vectors. */
  #grow(slots: number): void {
    const held = this.#data.length / this.#dimensions;
    if (slots <= held) return;
    const grown = new Float32Array(
      Math.min(this.#capacity, Math.max(slots, 2 * held, 16)) * this.#dimensions,
    );
    grown.set(this.#data);
    this.#data = grown;
  }

  /** Adds or replaces. Returns true when it took a slot that was empty before. */
  add(vector: readonly number[], key: string): boolean {
    const normalised = normalise(vector);
    if (normalised === undefined) return false;
    if (this.#dimensions === 0) this.#dimensions = normalised.length;
    if (normalised.length !== this.#dimensions) return false;
    const existing = this.#slotOf.get(key);
    if (existing !== undefined) {
      this.#data.set(normalised, existing * this.#dimensions);
      return false;
    }
    const slot = this.#next;
    const tookEmptySlot = slot >= this.#count;
    if (tookEmptySlot) {
      this.#grow(slot + 1);
      this.#count = slot + 1;
    }
    const evicted = this.#keys[slot];
    if (evicted !== undefined) this.#slotOf.delete(evicted);
    this.#data.set(normalised, slot * this.#dimensions);
    this.#keys[slot] = key;
    this.#slotOf.set(key, slot);
    this.#next = (this.#next + 1) % this.#capacity;
    return tookEmptySlot;
  }

  /**
   * The most similar stored vector whose similarity is at least `threshold` and whose key the
   * caller still accepts (`accept` is only asked about candidates above the threshold).
   */
  search(
    vector: readonly number[],
    threshold: number,
    accept: (key: string) => boolean = () => true,
  ): { key: string; similarity: number } | undefined {
    const query = normalise(vector);
    const dimensions = this.#dimensions;
    if (query === undefined || query.length !== dimensions) return undefined;
    const data = this.#data;
    let best: { key: string; similarity: number } | undefined;
    for (let i = 0, offset = 0; i < this.#count; i++, offset += dimensions) {
      let dot = 0;
      for (let d = 0; d < dimensions; d++) dot += (data[offset + d] as number) * (query[d] as number);
      if (dot < threshold - SIMILARITY_SLACK || (best !== undefined && dot <= best.similarity)) continue;
      const key = this.#keys[i] as string;
      if (accept(key)) best = { key, similarity: dot };
    }
    return best;
  }

  size(): number {
    return this.#count;
  }
}

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

/** JSON with object keys sorted, so that key order never changes a hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object = asJson(value);
  if (object === undefined) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
    .join(",")}}`;
}

/** Longest question the semantic cache compares; longer ones go straight to the provider. */
const MAX_QUESTION_CHARS = 8000;

/**
 * The text of a message's content, or undefined if it holds anything but text (images, files,
 * audio, tool calls or tool results). Those cannot be compared as text, so the request skips the
 * semantic cache rather than risk matching two different pictures or tool results.
 */
function plainText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const part of content) {
    const p = asJson(part);
    if (p?.type !== "text" || typeof p.text !== "string") return undefined;
    texts.push(p.text);
  }
  return texts.join(" ");
}

/**
 * Splits a chat request into the question the semantic cache compares by meaning (the last user
 * message) and a scope hash of everything else, which must match exactly: model, settings, tools,
 * the system prompt and the whole conversation before the question (docs/adr/0006-cache.md).
 * Returns undefined when the request is not a plain-text chat request the cache can compare.
 */
export function splitRequest(
  body: Buffer,
  surface: UpstreamName,
): { scope: string; text: string } | undefined {
  let request: Json | undefined;
  try {
    request = asJson(JSON.parse(body.toString("utf8")));
  } catch {
    return undefined;
  }
  const messages = request?.messages;
  if (request === undefined || !Array.isArray(messages) || messages.length === 0) return undefined;

  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = asJson(messages[i]);
    if (m === undefined || typeof m.role !== "string") return undefined;
    if (m.tool_calls !== undefined || m.function_call !== undefined || m.tool_call_id !== undefined)
      return undefined;
    if (m.role === "tool" || m.role === "function") return undefined;
    if (plainText(m.content) === undefined) return undefined;
    if (m.role === "user") lastUser = i;
  }
  if (lastUser < 0) return undefined;
  const question = plainText(asJson(messages[lastUser])?.content) as string;
  if (question.trim() === "" || question.length > MAX_QUESTION_CHARS) return undefined;

  // Everything but the last user message's text is scope, compared exactly: the rest of the request,
  // the conversation before the question, anything after it (such as a prefilled answer), and the system prompt.
  const { messages: _messages, ...rest } = request;
  const context = messages.map((message, i) => (i === lastUser ? { role: "user" } : message));
  const scope = createHash("sha256").update(canonical({ surface, rest, context })).digest("hex");
  return { scope, text: question };
}

export interface EmbeddingsSettings {
  baseUrl: string;
  model: string;
  apiKeyEnv: string | null;
}

/** How long an embedding may take before the request goes on without the semantic cache. */
const EMBEDDING_TIMEOUT_MS = 2000;
/** The most of an embeddings reply that is read; a real one for a single text is far smaller. */
const MAX_EMBEDDING_REPLY_BYTES = 1024 * 1024;

/** Asks an OpenAI-style `/v1/embeddings` endpoint for the vector of one text. Rejects on any failure. */
export async function embed(
  settings: EmbeddingsSettings,
  text: string,
  env: Record<string, string | undefined>,
): Promise<number[]> {
  const key = settings.apiKeyEnv === null ? undefined : env[settings.apiKeyEnv];
  const res = await fetch(`${settings.baseUrl}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: settings.model, input: text }),
    signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`embeddings endpoint answered ${res.status}`);
  const replyText = await res.text();
  if (replyText.length > MAX_EMBEDDING_REPLY_BYTES) throw new Error("embeddings reply too large");
  const reply = asJson(JSON.parse(replyText));
  const first = Array.isArray(reply?.data) ? asJson(reply.data[0]) : undefined;
  const vector = first?.embedding;
  if (!Array.isArray(vector) || vector.length === 0 || !vector.every((x) => typeof x === "number")) {
    throw new Error("embeddings endpoint sent no usable vector");
  }
  return vector as number[];
}
