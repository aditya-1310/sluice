import { SseParser } from "../sse/parser.ts";
import type { UpstreamName } from "./config.ts";

/** Token counts for one request, in the same four buckets for every provider. */
export interface Usage {
  /** Input tokens billed at the normal input price. */
  inputTokens: number;
  /** Input tokens read from the provider's prompt cache, usually billed at a discount. */
  cachedInputTokens: number;
  /** Input tokens written to the provider's prompt cache, sometimes billed at a premium. */
  cacheWriteTokens: number;
  outputTokens: number;
}

/** A whole JSON reply larger than this is not kept in memory just to find its usage. */
const MAX_JSON_BYTES = 4 * 1024 * 1024;

/** A token count: a whole number no provider would exceed. Anything else is not trusted. */
const count = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

/** OpenAI counts cached tokens inside `prompt_tokens`; they are split out here. */
function openaiUsage(raw: unknown): Usage | undefined {
  const usage = asJson(raw);
  const prompt = count(usage?.prompt_tokens);
  const completion = count(usage?.completion_tokens);
  if (prompt === undefined || completion === undefined) return undefined;
  const cached = Math.min(prompt, count(asJson(usage?.prompt_tokens_details)?.cached_tokens) ?? 0);
  return {
    inputTokens: prompt - cached,
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: completion,
  };
}

/** Anthropic counts cache reads and writes outside `input_tokens` already. */
function anthropicUsage(raw: unknown): Partial<Usage> | undefined {
  const usage = asJson(raw);
  if (usage === undefined) return undefined;
  const result: Partial<Usage> = {};
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  if (input !== undefined) result.inputTokens = input;
  if (output !== undefined) result.outputTokens = output;
  if (cacheRead !== undefined) result.cachedInputTokens = cacheRead;
  if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  return result;
}

function complete(partial: Partial<Usage>): Usage | undefined {
  if (partial.inputTokens === undefined || partial.outputTokens === undefined) return undefined;
  return {
    inputTokens: partial.inputTokens,
    cachedInputTokens: partial.cachedInputTokens ?? 0,
    cacheWriteTokens: partial.cacheWriteTokens ?? 0,
    outputTokens: partial.outputTokens,
  };
}

/**
 * Watches a copy of a reply's bytes for the token counts the provider reports.
 * It never changes or holds back the reply itself (docs/adr/0005-limits-and-ledger.md).
 */
export class UsageReader {
  readonly #surface: UpstreamName;
  readonly #kind: "json" | "sse" | "other";
  #jsonChunks: Buffer[] = [];
  #jsonBytes = 0;
  readonly #sse = new SseParser();
  #streamed: Partial<Usage> = {};
  /** Anthropic's final output count only arrives in message_delta; a stream without one is incomplete. */
  #sawMessageDelta = false;
  #openaiStreamUsage: Usage | undefined;

  constructor(contentType: string, surface: UpstreamName) {
    this.#surface = surface;
    const type = contentType.toLowerCase();
    this.#kind = type.startsWith("text/event-stream") ? "sse" : type.includes("json") ? "json" : "other";
  }

  push(chunk: Buffer): void {
    if (this.#kind === "json") {
      this.#jsonBytes += chunk.length;
      if (this.#jsonBytes <= MAX_JSON_BYTES) this.#jsonChunks.push(chunk);
      else this.#jsonChunks = [];
      return;
    }
    if (this.#kind !== "sse") return;
    for (const data of this.#sse.push(chunk)) {
      if (data === "[DONE]") continue;
      let event: Json | undefined;
      try {
        event = asJson(JSON.parse(data));
      } catch {
        continue;
      }
      if (event === undefined) continue;
      if (this.#surface === "openai") {
        const usage =
          event.usage === undefined || event.usage === null ? undefined : openaiUsage(event.usage);
        if (usage !== undefined) this.#openaiStreamUsage = usage;
      } else if (event.type === "message_start") {
        // Its output count is a placeholder (usually 1); the real one comes in message_delta.
        const { outputTokens: _placeholder, ...inputSide } =
          anthropicUsage(asJson(event.message)?.usage) ?? {};
        Object.assign(this.#streamed, inputSide);
      } else if (event.type === "message_delta") {
        // The output count in message_delta is the final total, not an increment.
        const delta = anthropicUsage(event.usage);
        if (delta?.outputTokens !== undefined) this.#sawMessageDelta = true;
        Object.assign(this.#streamed, delta);
      }
    }
  }

  /** The reported usage, or undefined when the reply did not report it in a form that can be trusted. */
  result(): Usage | undefined {
    if (this.#kind === "sse") {
      if (this.#surface === "openai") return this.#openaiStreamUsage;
      return this.#sawMessageDelta ? complete(this.#streamed) : undefined;
    }
    if (this.#kind !== "json" || this.#jsonBytes > MAX_JSON_BYTES) return undefined;
    let reply: Json | undefined;
    try {
      reply = asJson(JSON.parse(Buffer.concat(this.#jsonChunks).toString("utf8")));
    } catch {
      return undefined;
    }
    if (reply === undefined) return undefined;
    if (this.#surface === "openai") return openaiUsage(reply.usage);
    const partial = anthropicUsage(reply.usage);
    return partial === undefined ? undefined : complete(partial);
  }
}

/** The two things the gateway reads from a request body. The body itself is forwarded untouched. */
export function inspectRequest(body: Buffer): { model: string | null; maxOutputTokens: number } {
  let request: Json | undefined;
  try {
    request = asJson(JSON.parse(body.toString("utf8")));
  } catch {
    request = undefined;
  }
  const model = typeof request?.model === "string" ? request.model : null;
  const maxOutputTokens = count(request?.max_tokens) ?? count(request?.max_completion_tokens) ?? 0;
  return { model, maxOutputTokens };
}

/** A rough upper estimate made before the request is sent: about four bytes per input token, plus the output cap. */
export function estimateTokens(body: Buffer, maxOutputTokens: number): number {
  return Math.ceil(body.length / 4) + maxOutputTokens;
}
