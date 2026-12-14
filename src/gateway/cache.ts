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

/**
 * Embeddings of stored prompts, searched by brute force: one dot product per stored vector.
 * Vectors are normalised when added, so a dot product is the cosine similarity. Holds at most
 * `capacity` vectors and overwrites the oldest when full.
 */
export class VectorIndex {
  readonly #capacity: number;
  readonly #vectors: Float32Array[] = [];
  readonly #keys: string[] = [];
  #next = 0;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  add(vector: readonly number[], key: string): void {
    const normalised = normalise(vector);
    if (normalised === undefined) return;
    this.#vectors[this.#next] = normalised;
    this.#keys[this.#next] = key;
    this.#next = (this.#next + 1) % this.#capacity;
  }

  /** The most similar stored vector, if its cosine similarity is at least `threshold`. */
  search(vector: readonly number[], threshold: number): { key: string; similarity: number } | undefined {
    const query = normalise(vector);
    if (query === undefined) return undefined;
    let best = -Infinity;
    let bestIndex = -1;
    for (let i = 0; i < this.#vectors.length; i++) {
      const stored = this.#vectors[i] as Float32Array;
      if (stored.length !== query.length) continue;
      let dot = 0;
      for (let d = 0; d < query.length; d++) dot += (stored[d] as number) * (query[d] as number);
      if (dot > best) {
        best = dot;
        bestIndex = i;
      }
    }
    return bestIndex >= 0 && best >= threshold
      ? { key: this.#keys[bestIndex] as string, similarity: best }
      : undefined;
  }

  size(): number {
    return this.#vectors.length;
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

/** The text of a message's content: a string, or the text parts of a list of parts. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = asJson(part);
      return p?.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .filter((text) => text !== "")
    .join(" ");
}

/**
 * Splits a chat request into the conversation, which the semantic cache compares by meaning, and a
 * scope hash of everything else, which must match exactly: model, settings, tools, and the system
 * prompt (docs/adr/0006-cache.md). Returns undefined for anything that is not a JSON chat request.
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

  const { messages: _messages, system: anthropicSystem, ...rest } = request;
  const system: unknown[] = surface === "anthropic" ? [anthropicSystem ?? null] : [];
  const lines: string[] = [];
  for (const message of messages) {
    const m = asJson(message);
    const role = typeof m?.role === "string" ? m.role : "";
    if (surface === "openai" && (role === "system" || role === "developer")) {
      system.push(m);
      continue;
    }
    lines.push(`${role}: ${contentText(m?.content)}`);
  }
  if (surface === "openai" && anthropicSystem !== undefined) rest.system = anthropicSystem;
  const scope = createHash("sha256").update(canonical({ rest, system })).digest("hex");
  return { scope, text: lines.join("\n") };
}

export interface EmbeddingsSettings {
  baseUrl: string;
  model: string;
  apiKeyEnv: string | null;
}

/** How long an embedding may take before the request goes on without the semantic cache. */
const EMBEDDING_TIMEOUT_MS = 5000;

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
  const reply = asJson(await res.json());
  const first = Array.isArray(reply?.data) ? asJson(reply.data[0]) : undefined;
  const vector = first?.embedding;
  if (!Array.isArray(vector) || vector.length === 0 || !vector.every((x) => typeof x === "number")) {
    throw new Error("embeddings endpoint sent no usable vector");
  }
  return vector as number[];
}
