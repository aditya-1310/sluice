import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fnv1a } from "../stats/rng.ts";
import { Ledger } from "./ledger.ts";
import { type Profile, scriptFor } from "./profile.ts";
import { countTokens } from "./tokens.ts";

export interface MockServer {
  /** Base URL, for example http://127.0.0.1:9000 */
  url: string;
  profile: Profile;
  ledger: Ledger;
  /** How many request ids the mock is remembering for attempt counting. */
  rememberedIds(): number;
  /** Empties the ledger and forgets which request ids have been seen. */
  reset(): void;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1 << 20;

interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

const usageOf = (prompt: number, completion: number): Usage => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  total_tokens: prompt + completion,
});

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

const errorBody = (type: string, message: string) => ({ error: { type, message } });

/**
 * Reads the request body, or returns undefined when it is larger than the limit.
 * Past the limit it keeps reading but stops storing: the client only sees the
 * 413 if its upload is allowed to finish. Cutting the upload short would
 * reset the connection instead. There is deliberately no second limit on the
 * draining: this is a test tool that only ever listens on localhost.
 */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks);
}

/**
 * Waits until the clock reaches `targetMs` (a `performance.now()` value).
 * Timers can fire a fraction of a millisecond early, so this re-checks the
 * clock: the mock must never answer before its scripted time. Rejects if the
 * client goes away first.
 */
async function sleepUntil(targetMs: number, clientGone: AbortSignal): Promise<void> {
  for (;;) {
    clientGone.throwIfAborted();
    const remaining = targetMs - performance.now();
    if (remaining <= 0) return;
    await sleep(Math.ceil(remaining), undefined, { signal: clientGone });
  }
}

function streamChunk(model: string, delta: Record<string, string>, finishReason: string | null): string {
  const chunk = {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** Message content is either a string or a list of parts, of which only the text parts carry tokens. */
/** Length of the fake embeddings. Large enough that unrelated short texts rarely collide. */
const EMBEDDING_DIMS = 256;

/**
 * A deterministic stand-in for an embedding model: each word adds +1 or -1 in a position chosen by
 * hashing it ("feature hashing"). Texts that share words point the same way; case and punctuation
 * do not matter. It knows nothing about meaning, which is fine for testing the cache's plumbing.
 */
function fakeEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMS).fill(0);
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word === "") continue;
    const slot = fnv1a(word) % EMBEDDING_DIMS;
    vector[slot] = (vector[slot] as number) + (fnv1a(`${word}#sign`) & 1 ? 1 : -1);
  }
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0)) || 1;
  return vector.map((x) => x / norm);
}

function promptTokensOf(messages: unknown[]): number {
  let total = 0;
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    if (typeof content === "string") {
      total += countTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content as { type?: unknown; text?: unknown }[]) {
        if (part?.type === "text" && typeof part.text === "string") total += countTokens(part.text);
      }
    }
  }
  return total;
}

export async function startMockServer(
  profile: Profile,
  listen: { port?: number; host?: string } = {},
): Promise<MockServer> {
  const { port = 0, host = "127.0.0.1" } = listen;
  const ledger = new Ledger();
  let requestsWithoutId = 0;
  /** How often each request id has arrived. A retry reuses its id and must not get the same fault again. */
  const attemptsById = new Map<string, number>();
  const reset = () => {
    ledger.reset();
    attemptsById.clear();
  };

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    if (body === undefined) {
      sendJson(res, 413, errorBody("invalid_request_error", "request body too large"), {
        connection: "close",
      });
      return;
    }
    let request: {
      model?: unknown;
      stream?: unknown;
      stream_options?: { include_usage?: unknown };
      messages?: unknown;
    };
    try {
      request = JSON.parse(body.toString("utf8"));
    } catch {
      sendJson(res, 400, errorBody("invalid_request_error", "request body is not valid JSON"));
      return;
    }
    if (!Array.isArray(request?.messages) || request.messages.length === 0) {
      sendJson(res, 400, errorBody("invalid_request_error", "messages must be a non-empty array"));
      return;
    }

    const idHeader = req.headers["x-request-id"];
    const givenId = Array.isArray(idHeader) ? idHeader[0] : idHeader;
    const requestId = givenId ?? `auto-${++requestsWithoutId}`;
    // Attempt 0 is scripted from the id itself, attempt n from "id#n". The first attempt is therefore
    // the same as before retries existed, and a repeated run still behaves exactly the same.
    // Generated ids can never repeat, so only ids the client sent are remembered.
    const attempt = givenId === undefined ? 0 : (attemptsById.get(givenId) ?? 0);
    if (givenId !== undefined) attemptsById.set(givenId, attempt + 1);
    const script = scriptFor(profile, attempt === 0 ? requestId : `${requestId}#${attempt}`);
    const model = typeof request.model === "string" ? request.model : "mock-model";

    // Faults that happen before the provider does any work bill nothing.
    if (script.fault === "error") {
      ledger.record({ requestId, status: 503, promptTokens: 0, completionTokens: 0, truncated: false });
      sendJson(res, 503, errorBody("server_error", "mock: injected upstream error"));
      return;
    }
    if (script.fault === "rate_limit") {
      ledger.record({ requestId, status: 429, promptTokens: 0, completionTokens: 0, truncated: false });
      sendJson(res, 429, errorBody("rate_limit_exceeded", "mock: injected rate limit"), {
        "retry-after": "1",
      });
      return;
    }

    // From here the reply takes time, and the client may leave before it ends.
    const clientGone = new AbortController();
    res.on("close", () => clientGone.abort());
    res.on("error", () => {});

    const promptTokens = promptTokensOf(request.messages);
    const hang = script.fault === "hang";
    const firstTokenAt = performance.now() + script.ttftMs + (script.fault === "spike" ? profile.spikeMs : 0);
    let tokensSent = 0;

    try {
      if (request.stream === true) {
        await sleepUntil(firstTokenAt, clientGone.signal);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        // Node holds headers back until the first body write. Send them now, so a reply that
        // stalls before its first token still looks like "200, then silence" to the client.
        res.flushHeaders();
        const tokensToSend = hang ? script.hangAfter : script.outputTokens;
        for (let i = 0; i < tokensToSend; i++) {
          // Each token is timed from the first one, so small timer errors do not add up.
          clientGone.signal.throwIfAborted();
          if (i > 0) await sleepUntil(firstTokenAt + i * script.tokenIntervalMs, clientGone.signal);
          res.write(
            streamChunk(model, i === 0 ? { role: "assistant", content: "tok " } : { content: "tok " }, null),
          );
          tokensSent++;
        }
        if (!hang) {
          clientGone.signal.throwIfAborted();
          res.write(streamChunk(model, {}, "stop"));
          if (request.stream_options?.include_usage === true) {
            const usageChunk = {
              id: "chatcmpl-mock",
              object: "chat.completion.chunk",
              model,
              choices: [],
              usage: usageOf(promptTokens, tokensSent),
            };
            res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
          }
          res.end("data: [DONE]\n\n");
        }
      } else if (!hang) {
        await sleepUntil(
          firstTokenAt + (script.outputTokens - 1) * script.tokenIntervalMs,
          clientGone.signal,
        );
        tokensSent = script.outputTokens;
        sendJson(res, 200, {
          id: "chatcmpl-mock",
          object: "chat.completion",
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: Array(tokensSent).fill("tok").join(" ") },
              finish_reason: "stop",
            },
          ],
          usage: usageOf(promptTokens, tokensSent),
        });
      }

      if (hang) {
        // Stall, then cut the connection without a clean end, like a provider that died mid-reply.
        await sleepUntil(performance.now() + profile.hangMs, clientGone.signal);
        ledger.record({
          requestId,
          status: 200,
          promptTokens,
          completionTokens: tokensSent,
          truncated: true,
        });
        res.destroy();
        return;
      }
      ledger.record({ requestId, status: 200, promptTokens, completionTokens: tokensSent, truncated: false });
    } catch (error) {
      if (!clientGone.signal.aborted) throw error;
      ledger.record({ requestId, status: 499, promptTokens, completionTokens: tokensSent, truncated: true });
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://mock");
    switch (url.pathname) {
      case "/v1/chat/completions":
        if (req.method !== "POST") {
          sendJson(res, 405, errorBody("invalid_request_error", "use POST"), { allow: "POST" });
          return;
        }
        await chat(req, res);
        return;
      case "/v1/embeddings": {
        if (req.method !== "POST") {
          sendJson(res, 405, errorBody("invalid_request_error", "use POST"), { allow: "POST" });
          return;
        }
        const body = await readBody(req);
        let input: unknown;
        try {
          input = JSON.parse(body?.toString("utf8") ?? "").input;
        } catch {
          sendJson(res, 400, errorBody("invalid_request_error", "request body is not valid JSON"));
          return;
        }
        const texts = typeof input === "string" ? [input] : input;
        if (!Array.isArray(texts) || texts.length === 0 || !texts.every((t) => typeof t === "string")) {
          sendJson(
            res,
            400,
            errorBody("invalid_request_error", "input must be a string or a list of strings"),
          );
          return;
        }
        const tokens = texts.reduce((sum, t) => sum + countTokens(t), 0);
        sendJson(res, 200, {
          object: "list",
          model: "mock-embedding",
          data: texts.map((text, index) => ({ object: "embedding", index, embedding: fakeEmbedding(text) })),
          usage: { prompt_tokens: tokens, total_tokens: tokens },
        });
        return;
      }
      case "/_mock/ledger":
        sendJson(res, 200, {
          totals: ledger.totals(),
          ...(url.searchParams.get("entries") === "1" ? { entries: ledger.entries() } : {}),
        });
        return;
      case "/_mock/reset":
        reset();
        res.writeHead(204).end();
        return;
      case "/healthz":
        sendJson(res, 200, { status: "ok" });
        return;
      default:
        sendJson(res, 404, errorBody("not_found", `no route for ${url.pathname}`));
    }
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, errorBody("server_error", `mock failed: ${String(error)}`));
    });
  });
  // Node closes idle keep-alive connections after 5 s by default. A load test
  // with pauses would then hit sockets the server is closing at that moment
  // and report connection errors that are the mock's fault, not the target's.
  server.keepAliveTimeout = 10 * 60_000;
  server.headersTimeout = 10 * 60_000 + 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://${host}:${address.port}`,
    profile,
    ledger,
    reset,
    rememberedIds: () => attemptsById.size,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
