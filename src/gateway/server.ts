import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { KeyStore } from "./auth.ts";
import { CircuitBreaker } from "./breaker.ts";
import { type CachedReply, embed, ReplyStore, splitRequest, VectorIndex } from "./cache.ts";
import type { GatewayConfig, UpstreamName } from "./config.ts";
import { sendError } from "./errors.ts";
import { Forwarder, type RequestState } from "./forward.ts";
import { type LedgerEntry, LedgerWriter } from "./ledger.ts";
import { RateLimiter } from "./limiter.ts";
import { maskRequest } from "./pii.ts";
import { estimateTokens, inspectRequest } from "./usage.ts";

export interface Gateway {
  /** Base URL, for example http://127.0.0.1:8080 */
  url: string;
  close(): Promise<void>;
}

export interface GatewayOptions {
  /** Where provider keys are read from. Defaults to the process environment. */
  env?: Record<string, string | undefined>;
  /** Receives each access-log line. Defaults to standard output. */
  log?: (line: string) => void;
}

/** The paths the gateway serves, and which provider surface each belongs to. Nothing else is forwarded. */
const ROUTES: Record<string, { upstream: UpstreamName; method: string }> = {
  "/v1/chat/completions": { upstream: "openai", method: "POST" },
  "/v1/embeddings": { upstream: "openai", method: "POST" },
  "/v1/models": { upstream: "openai", method: "GET" },
  "/v1/messages": { upstream: "anthropic", method: "POST" },
  "/v1/messages/count_tokens": { upstream: "anthropic", method: "POST" },
};

/** How far past the limit an upload is still read and thrown away, so that its sender gets to see the 413. */
const OVERSIZE_GRACE_BYTES = 1024 * 1024;

/**
 * Reads the whole request body. Resolves with undefined as soon as the body
 * goes over the limit, so the caller can answer 413 straight away. The rest
 * of the upload is then discarded for a while (a sender only sees the 413 if
 * it is allowed to finish), and past the grace amount the connection is cut:
 * nobody gets to make the gateway read without end.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      resolve(undefined);
      if (size > limit + OVERSIZE_GRACE_BYTES) req.destroy();
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    // "close" also follows a normal "end"; by then the promise is settled and this does nothing.
    req.on("close", () => reject(new Error("the client closed the connection during the upload")));
  });
}

export async function startGateway(config: GatewayConfig, options: GatewayOptions = {}): Promise<Gateway> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const keys = new KeyStore(config.keys);
  const forwarder = new Forwarder(config, env);
  const limiter = new RateLimiter(config.keys);
  const ledger = config.ledgerPath === null ? undefined : new LedgerWriter(config.ledgerPath);
  const cacheEnabled = config.cache.exact || config.cache.semantic !== null;
  const replies = new ReplyStore({ maxBytes: config.cache.maxBytes, ttlMs: config.cache.ttlMs });
  /**
   * One vector index per scope (client key, path, provider headers, and everything in the request but
   * the question). The Map's order is least recently used first; whole scopes are dropped to keep the
   * total number of vectors within cache.maxVectors.
   */
  const indexes = new Map<string, VectorIndex>();
  let vectorCount = 0;
  const useIndex = (scopeKey: string, create: boolean) => {
    let index = indexes.get(scopeKey);
    if (index !== undefined) indexes.delete(scopeKey);
    else if (create) index = new VectorIndex(config.cache.maxVectors);
    if (index !== undefined) indexes.set(scopeKey, index);
    return index;
  };
  const remember = (scopeKey: string, vector: number[], replyKey: string) => {
    if ((useIndex(scopeKey, true) as VectorIndex).add(vector, replyKey)) vectorCount++;
    for (const [oldest, index] of indexes) {
      if (vectorCount <= config.cache.maxVectors) break;
      indexes.delete(oldest);
      vectorCount -= index.size();
    }
  };
  /** A failing embeddings endpoint is left alone for a while instead of slowing every request down. */
  const embeddingsBreaker = new CircuitBreaker({ failureThreshold: 3, openMs: 30_000 });
  /** Request headers that change what a provider does; two requests that differ in them never share a reply. */
  const PROVIDER_HEADERS = [
    "anthropic-version",
    "anthropic-beta",
    "openai-beta",
    "openai-organization",
    "openai-project",
  ];
  const sha256 = (...parts: (string | Buffer)[]) => {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part).update("\0");
    return hash.digest("hex");
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? "/", "http://gateway");
    } catch {
      // Answered below, after the access log is set up, so that even this request leaves a line.
    }
    if (url?.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
      return;
    }

    const startedAt = performance.now();
    const optedOut = req.headers["x-sluice-cache"] === "off";
    // Every reply says what the cache did; a hit overwrites this.
    if (cacheEnabled) res.setHeader("x-sluice-cache", optedOut ? "off" : "miss");
    const route = url === undefined ? undefined : ROUTES[url.pathname];
    const surface = route?.upstream ?? "openai";
    const state: RequestState = {
      keyId: undefined,
      attempts: 0,
      target: undefined,
      error: undefined,
      firstTarget: undefined,
      relayedStatus: undefined,
      usage: undefined,
      capture: undefined,
      unmask: undefined,
    };
    let cacheHit: "exact" | "semantic" | undefined;
    if (config.accessLog) {
      res.on("close", () => {
        log(
          JSON.stringify({
            time: new Date().toISOString(),
            key: state.keyId ?? null,
            method: req.method,
            path: url?.pathname ?? null,
            upstream: route?.upstream ?? null,
            target: state.target ?? null,
            attempts: state.attempts,
            // The status that was sent, or 0 if the connection ended before any was.
            status: res.headersSent ? res.statusCode : 0,
            // Why the reply did not complete, if it did not.
            error: state.error ?? (res.writableFinished ? null : "client_closed"),
            ms: Math.round((performance.now() - startedAt) * 100) / 100,
            requestId: req.headers["x-request-id"] ?? null,
          }),
        );
      });
    }

    if (url === undefined) {
      sendError(res, surface, "bad_request", "the request target could not be parsed");
      return;
    }
    if (route === undefined) {
      sendError(res, surface, "not_found", `no route for ${url.pathname}`);
      return;
    }
    if (req.method !== route.method) {
      sendError(res, surface, "method_not_allowed", `use ${route.method}`, { allow: route.method });
      return;
    }
    state.keyId = keys.authenticate(req.headers);
    if (state.keyId === undefined) {
      sendError(res, surface, "invalid_api_key", "missing or invalid API key");
      return;
    }

    const tooLarge = () =>
      sendError(res, surface, "request_too_large", `request body is over ${config.maxBodyBytes} bytes`, {
        connection: "close",
      });
    // A declared length over the limit can be refused without reading anything.
    if (Number(req.headers["content-length"] ?? 0) > config.maxBodyBytes) {
      tooLarge();
      return;
    }
    const body = await readBody(req, config.maxBodyBytes);
    if (body === undefined) {
      tooLarge();
      return;
    }

    // The client may have left during the upload; then nothing is admitted, so nothing needs settling.
    if (res.destroyed) return;
    const { model, maxOutputTokens } = inspectRequest(body);
    const estimate = estimateTokens(body, maxOutputTokens);
    const keyId = state.keyId;
    const rateLimited = (limit: string, retryAfterMs: number) =>
      sendError(res, surface, "rate_limit_exceeded", `this key is over its ${limit} limit`, {
        "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      });

    // Personal data is replaced with placeholders before anything leaves the gateway (ADR 0007).
    // A request with nothing to mask is forwarded unchanged.
    let masked: ReturnType<typeof maskRequest>;
    try {
      masked =
        route.method === "GET" && body.length === 0
          ? { body, mapping: new Map() }
          : maskRequest(body, route.upstream, config.pii.mask);
    } catch {
      sendError(
        res,
        surface,
        "bad_request",
        "with personal-data masking on, the request body must be a JSON object",
      );
      return;
    }
    if (masked.mapping.size > 0) {
      state.unmask = masked.mapping;
      // Stored replies only make sense with the mapping of the request that produced them.
      if (cacheEnabled) res.setHeader("x-sluice-cache", "off");
    }

    // Cache keys cover the client key (never shared, docs/adr/0006-cache.md), the path and query, and
    // the request headers that change what the provider does.
    const useCache = cacheEnabled && !optedOut && masked.mapping.size === 0;
    const providerHeaders = PROVIDER_HEADERS.map((name) => String(req.headers[name] ?? "")).join("\n");
    const exactKey = useCache ? sha256(keyId, url.pathname, url.search, providerHeaders, body) : "";
    const exactHit = useCache && config.cache.exact ? replies.get(exactKey) : undefined;

    // A cache hit uses a request from the key's allowance but no tokens.
    const admission =
      exactHit !== undefined ? limiter.admitRequestOnly(keyId) : limiter.admit(keyId, estimate);
    if (!admission.ok) {
      rateLimited(admission.limit, admission.retryAfterMs);
      return;
    }
    const tokensReserved = exactHit === undefined ? estimate : 0;

    res.on("close", () => {
      const relayedOk =
        state.relayedStatus !== undefined && state.relayedStatus >= 200 && state.relayedStatus < 300;
      const source: LedgerEntry["source"] =
        cacheHit !== undefined ? "cache" : state.usage ? "provider" : relayedOk ? "estimate" : "none";
      const usage =
        state.usage ??
        (source === "estimate"
          ? {
              inputTokens: estimate - maxOutputTokens,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: maxOutputTokens,
            }
          : { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 });
      // The estimate taken at admission is replaced by what was really used. With no reported
      // usage the estimate stands; with no successful reply, or an answer from the cache, nothing was used.
      const used =
        cacheHit !== undefined
          ? 0
          : usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens;
      limiter.settle(keyId, tokensReserved, used);
      if (ledger === undefined || (state.attempts === 0 && cacheHit === undefined)) return;
      const requestId = req.headers["x-request-id"];
      ledger.record({
        time: new Date().toISOString(),
        key: keyId,
        requestId: typeof requestId === "string" ? requestId : null,
        target: state.target ?? null,
        model,
        status: res.headersSent ? res.statusCode : 0,
        source,
        ...usage,
        attempts: state.attempts,
        fallback: state.firstTarget !== undefined && state.target !== state.firstTarget,
        ...(cacheHit === undefined ? {} : { cacheHit }),
      });
    });

    const serve = (reply: CachedReply, kind: "exact" | "semantic") => {
      cacheHit = kind;
      state.usage = reply.usage;
      res.writeHead(200, {
        "content-type": reply.contentType,
        "content-length": reply.body.length,
        "x-sluice-cache": kind === "exact" ? "hit" : "semantic-hit",
      });
      res.end(reply.body);
    };
    if (exactHit !== undefined) {
      serve(exactHit, "exact");
      return;
    }

    if (useCache) {
      let vector: number[] | undefined;
      let scopeKey: string | undefined;
      const semantic = config.cache.semantic;
      const split = semantic === null ? undefined : splitRequest(body, route.upstream);
      if (semantic !== null && split !== undefined && embeddingsBreaker.allow()) {
        scopeKey = sha256(keyId, url.pathname, url.search, providerHeaders, split.scope);
        // Without an embedding the request simply skips the semantic cache.
        vector = await embed(semantic.embeddings, split.text, env).then(
          (v) => {
            embeddingsBreaker.onSuccess();
            return v;
          },
          () => {
            embeddingsBreaker.onFailure();
            return undefined;
          },
        );
        if (res.destroyed) return;
        const index = vector === undefined ? undefined : useIndex(scopeKey, false);
        // A stored vector may point at a reply that has since expired or been evicted; those are skipped.
        const match =
          vector === undefined
            ? undefined
            : index?.search(vector, semantic.threshold, (key) => replies.get(key) !== undefined);
        const stored = match === undefined ? undefined : replies.get(match.key);
        if (stored !== undefined) {
          serve(stored, "semantic");
          return;
        }
      }
      state.capture = (reply) => {
        replies.set(exactKey, reply);
        if (vector !== undefined && scopeKey !== undefined) remember(scopeKey, vector, exactKey);
      };
    }
    await forwarder.forward(req, res, state, route.upstream, url, masked.body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      // Reading the request failed, almost always because the client disconnected mid-upload.
      res.destroy();
    });
  });
  server.maxConnections = config.maxConnections;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listen.port, config.listen.host, resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://${config.listen.host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        forwarder.close();
      }).then(() => ledger?.close()),
  };
}
