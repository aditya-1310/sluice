import http, {
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { CircuitBreaker } from "./breaker.ts";
import type { CachedReply } from "./cache.ts";
import type { GatewayConfig, ResilienceConfig, UpstreamName, UpstreamTarget } from "./config.ts";
import { sendError } from "./errors.ts";
import { SseUnmasker, unmaskBody } from "./pii.ts";
import { RetryBudget } from "./retry-budget.ts";
import { type Usage, UsageReader } from "./usage.ts";

/** What the access log needs to know about one request. */
export interface RequestState {
  keyId: string | undefined;
  /** Requests sent to providers for this one client request. */
  attempts: number;
  /** The provider that produced the final answer, or the last one tried. */
  target: string | undefined;
  /** Set when the gateway cut a reply short because of the provider. */
  error: "upstream_broke" | "upstream_idle_timeout" | undefined;
  /** The first provider tried. If the answer came from another one, the request failed over. */
  firstTarget: string | undefined;
  /** The status of the provider reply that was relayed, if one was. */
  relayedStatus: number | undefined;
  /** Token counts the relayed reply reported, once it has arrived in full. */
  usage: Usage | undefined;
  /** Called with a successful reply once it has arrived in full, to store it in the cache. */
  capture: ((reply: CachedReply) => void) | undefined;
  /** Placeholders put into the request and their real values, to put back into the reply (ADR 0007). */
  unmask: ReadonlyMap<string, string> | undefined;
}

/**
 * Request headers that are passed on. Everything else a client sends (cookies,
 * forwarding headers, its own credential) stops here.
 */
const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "user-agent",
  "x-request-id",
  "idempotency-key",
  "anthropic-version",
  "anthropic-beta",
  "openai-organization",
  "openai-project",
  "openai-beta",
]);
const isForwardedRequestHeader = (name: string) =>
  FORWARDED_REQUEST_HEADERS.has(name) || name.startsWith("x-stainless-");

/** Headers that describe one connection, not the message, and so must not be copied to another connection. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Provider responses that may succeed if tried again, here or elsewhere. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

interface Provider {
  target: UpstreamTarget;
  transport: typeof http | typeof https;
  agent: http.Agent;
  breaker: CircuitBreaker;
}

/** How one try at one provider ended. */
type Attempt =
  | { kind: "response"; upstreamReq: ClientRequest; upstreamRes: IncomingMessage }
  | { kind: "failed"; reason: "unreachable" | "timeout"; deadPooledConnection: boolean }
  /** No pooled connection to this provider became free in time. The provider never saw the request. */
  | { kind: "busy" }
  | { kind: "client_left" };

/**
 * Retry-After as milliseconds from now. It may be whole seconds or an HTTP date.
 * Missing means no wait; a value that cannot be read is treated as "too long to wait",
 * so the provider is left alone for the rest of the request rather than hammered.
 */
export function retryAfterMs(header: string | undefined): number {
  if (header === undefined) return 0;
  const text = header.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Math.max(0, Number(text) * 1000);
  const date = Date.parse(text);
  return Number.isNaN(date) ? Number.POSITIVE_INFINITY : Math.max(0, date - Date.now());
}

/** How many times in a row a dead pooled connection is replaced for free before it counts as a failure. */
const FREE_POOL_RETRIES = 3;

/**
 * Sends requests to providers and relays their replies. Owns everything that
 * outlives a single request: connection pools, circuit breakers and the retry budget.
 */
export class Forwarder {
  readonly #providers: Record<UpstreamName, Provider[]>;
  readonly #settings: ResilienceConfig;
  readonly #budget: RetryBudget;
  readonly #env: Record<string, string | undefined>;
  /** A reply larger than this is relayed but not kept for the cache. */
  readonly #maxCacheEntryBytes: number;

  constructor(config: GatewayConfig, env: Record<string, string | undefined>) {
    this.#settings = config.resilience;
    this.#maxCacheEntryBytes = config.cache.maxEntryBytes;
    this.#env = env;
    const r = config.resilience;
    this.#budget = new RetryBudget({
      ratio: r.retryBudgetRatio,
      minPerSecond: r.retryBudgetMinPerSecond,
      max: r.retryBudgetMax,
    });
    const build = (target: UpstreamTarget): Provider => {
      const transport = target.baseUrl.startsWith("https:") ? https : http;
      return {
        target,
        transport,
        // Connections are kept open and reused, up to a cap per provider.
        agent: new transport.Agent({ keepAlive: true, maxSockets: config.maxSocketsPerUpstream }),
        breaker: new CircuitBreaker({ failureThreshold: r.breakerFailureThreshold, openMs: r.breakerOpenMs }),
      };
    };
    this.#providers = {
      openai: config.upstreams.openai.map(build),
      anthropic: config.upstreams.anthropic.map(build),
    };
  }

  close(): void {
    for (const provider of [...this.#providers.openai, ...this.#providers.anthropic])
      provider.agent.destroy();
  }

  /**
   * Tries providers until one gives an answer worth relaying, then relays it.
   * Retrying or moving to another provider is only possible until the first byte
   * of a reply has been sent to the client (docs/adr/0004-resilience.md).
   */
  async forward(
    req: IncomingMessage,
    res: ServerResponse,
    state: RequestState,
    surface: UpstreamName,
    url: URL,
    body: Buffer,
  ): Promise<void> {
    // The client may have gone while its upload was being read.
    if (res.destroyed) return;
    this.#budget.recordRequest();
    const providers = this.#providers[surface];
    const triesOn = new Map<Provider, number>();
    /** Providers that asked for a longer pause than is worth waiting, for the rest of this request. */
    const excluded = new Set<Provider>();
    /** Earliest moment each provider may be asked again, from its Retry-After. */
    const notBefore = new Map<Provider, number>();

    /**
     * The provider for the next attempt, or undefined when the request should stop. A first try
     * at a provider this request has not used is free: it adds no load to a provider that is
     * already failing. Only a second try at the same provider is paid from the shared budget.
     */
    const nextProvider = (): Provider | undefined => {
      if (state.attempts >= this.#settings.maxAttempts) return undefined;
      const next = this.#choose(providers, triesOn, excluded);
      if (next === undefined || (triesOn.get(next) ?? 0) === 0 || this.#budget.tryWithdraw()) return next;
      next.breaker.release();
      return undefined;
    };

    let provider = this.#choose(providers, triesOn, excluded);
    if (provider === undefined) {
      sendError(
        res,
        surface,
        "upstream_unavailable",
        "every provider for this API is failing; try again shortly",
      );
      return;
    }
    for (;;) {
      const previousTries = triesOn.get(provider) ?? 0;
      if (previousTries > 0) {
        // Another try at the same provider: wait a random part of a doubling window (full jitter),
        // and at least as long as the provider asked.
        const backoff = Math.random() * this.#settings.backoffBaseMs * 2 ** (previousTries - 1);
        const wait = Math.max(backoff, (notBefore.get(provider) ?? 0) - performance.now());
        if (wait > 0) {
          const clientGone = new AbortController();
          const onClose = () => clientGone.abort();
          res.once("close", onClose);
          await sleep(wait, undefined, { signal: clientGone.signal }).catch(() => {});
          res.off("close", onClose);
        }
        if (res.destroyed) {
          provider.breaker.release();
          return;
        }
      }
      triesOn.set(provider, previousTries + 1);
      state.attempts++;
      state.target = provider.target.name;
      state.firstTarget ??= provider.target.name;

      let outcome = await this.#attempt(provider, req, res, surface, url, body);
      // A reused connection that failed before any answer was almost always closed by the
      // provider while idle, just as it was picked. Replace it, free of charge. After a provider
      // restart several pooled connections can be dead at once, hence a few tries.
      for (
        let i = 0;
        i < FREE_POOL_RETRIES && outcome.kind === "failed" && outcome.deadPooledConnection;
        i++
      ) {
        outcome = await this.#attempt(provider, req, res, surface, url, body);
      }

      if (outcome.kind === "client_left") {
        provider.breaker.release();
        return;
      }
      if (outcome.kind === "busy") {
        // The gateway's own connection limit, not the provider's fault: no breaker failure, and
        // this provider is not tried again for this request. Another provider may have room.
        provider.breaker.release();
        excluded.add(provider);
        const next = nextProvider();
        if (next !== undefined) {
          provider = next;
          continue;
        }
        sendError(
          res,
          surface,
          "gateway_busy",
          "too many requests are waiting for this provider; try again shortly",
        );
        return;
      }
      if (outcome.kind === "failed") {
        provider.breaker.onFailure();
        const next = nextProvider();
        if (next !== undefined) {
          provider = next;
          continue;
        }
        if (outcome.reason === "timeout") {
          sendError(res, surface, "upstream_timeout", "the provider did not answer in time");
        } else {
          sendError(res, surface, "upstream_unreachable", "the provider could not be reached");
        }
        return;
      }

      const status = outcome.upstreamRes.statusCode ?? 502;
      if (RETRYABLE_STATUSES.has(status)) {
        // Busy, not broken: a 429 says nothing about the provider's health.
        if (status === 429) provider.breaker.release();
        else provider.breaker.onFailure();
        if (status === 429 || status === 503) {
          const header = outcome.upstreamRes.headers["retry-after"];
          if (header !== undefined) {
            const waitMs = retryAfterMs(header);
            if (waitMs > this.#settings.maxRetryAfterMs) excluded.add(provider);
            else notBefore.set(provider, performance.now() + waitMs);
          }
        }
        const next = nextProvider();
        if (next !== undefined) {
          // Drop this answer and its connection. Reading the rest to keep the connection would mean
          // waiting on a provider that is misbehaving, with no limit on how long.
          outcome.upstreamReq.destroy();
          provider = next;
          continue;
        }
      }
      this.#relay(provider, outcome.upstreamReq, outcome.upstreamRes, res, state, surface);
      return;
    }
  }

  /**
   * The provider to try next: the least-tried one, in configured order, whose breaker lets a
   * request through. Asking the breaker may make this request its probe, so only the chosen
   * provider is asked.
   */
  #choose(
    providers: Provider[],
    triesOn: Map<Provider, number>,
    excluded: Set<Provider>,
  ): Provider | undefined {
    const candidates = providers
      .map((provider, index) => ({ provider, index, tries: triesOn.get(provider) ?? 0 }))
      .filter((c) => !excluded.has(c.provider))
      .sort((a, b) => a.tries - b.tries || a.index - b.index);
    return candidates.find((c) => c.provider.breaker.allow())?.provider;
  }

  /** One request to one provider, up to the moment its response headers arrive. */
  #attempt(
    provider: Provider,
    req: IncomingMessage,
    res: ServerResponse,
    surface: UpstreamName,
    url: URL,
    body: Buffer,
  ): Promise<Attempt> {
    return new Promise((resolve) => {
      // Built from the parsed path and query, never from the raw request line, so the
      // destination is always the configured provider whatever the client sent. Providers whose
      // base URL already ends at a versioned API root (such as /openai/v1 or Gemini's /v1beta/openai)
      // do not get a second /v1 prepended.
      const path = /\/v1(?:beta\/openai)?$/.test(provider.target.baseUrl)
        ? url.pathname.replace(/^\/v1(?=\/)/, "")
        : url.pathname;
      const target = new URL(provider.target.baseUrl + path + url.search);
      const headers: OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && isForwardedRequestHeader(name)) headers[name] = value;
      }
      if (req.method !== "GET") headers["content-length"] = body.length;
      // The client's key ends here. The provider gets its own key, in its own header.
      const { apiKeyEnv } = provider.target;
      const providerKey = apiKeyEnv === null ? undefined : this.#env[apiKeyEnv];
      if (providerKey) {
        if (surface === "anthropic") headers["x-api-key"] = providerKey;
        else headers.authorization = `Bearer ${providerKey}`;
      }

      const upstreamReq = provider.transport.request(target, {
        method: req.method,
        headers,
        agent: provider.agent,
      });
      let connectTimer: NodeJS.Timeout | undefined;
      let firstByteTimer: NodeJS.Timeout | undefined;
      let settled = false;
      const settle = (attempt: Attempt) => {
        if (settled) return;
        settled = true;
        clearTimeout(queueTimer);
        clearTimeout(firstByteTimer);
        clearTimeout(connectTimer);
        res.off("close", onClientGone);
        resolve(attempt);
      };
      const giveUp = (attempt: Attempt) => {
        settle(attempt);
        upstreamReq.destroy();
      };
      // Nothing has been written to the client yet, so a closed response means the client left.
      const onClientGone = () => giveUp({ kind: "client_left" });
      res.once("close", onClientGone);

      // Waiting for a free pooled connection is bounded like connecting is. If it runs out the
      // provider never saw the request, so this is not held against it.
      const queueTimer = setTimeout(() => giveUp({ kind: "busy" }), this.#settings.connectTimeoutMs);
      upstreamReq.on("socket", (socket) => {
        clearTimeout(queueTimer);
        firstByteTimer = setTimeout(
          () => giveUp({ kind: "failed", reason: "timeout", deadPooledConnection: false }),
          this.#settings.firstByteTimeoutMs,
        );
        if (!socket.connecting) return;
        connectTimer = setTimeout(
          () => giveUp({ kind: "failed", reason: "unreachable", deadPooledConnection: false }),
          this.#settings.connectTimeoutMs,
        );
        socket.once("connect", () => clearTimeout(connectTimer));
      });
      upstreamReq.on("response", (upstreamRes) => settle({ kind: "response", upstreamReq, upstreamRes }));
      upstreamReq.on("error", () =>
        settle({ kind: "failed", reason: "unreachable", deadPooledConnection: upstreamReq.reusedSocket }),
      );
      upstreamReq.end(body);
    });
  }

  /** Passes the provider's response to the client as it arrives. From here on nothing can be retried. */
  #relay(
    provider: Provider,
    upstreamReq: ClientRequest,
    upstreamRes: IncomingMessage,
    res: ServerResponse,
    state: RequestState,
    surface: UpstreamName,
  ): void {
    let clientLeft = false;
    const status = upstreamRes.statusCode ?? 502;
    state.relayedStatus = status;
    // A copy of a successful reply's bytes is watched for the token counts the provider reports.
    // An encoded (compressed) reply cannot be read without decoding it, so its usage is not looked for.
    const usageReader =
      status >= 200 && status < 300 && upstreamRes.headers["content-encoding"] === undefined
        ? new UsageReader(String(upstreamRes.headers["content-type"] ?? ""), surface)
        : undefined;
    // If the provider's reply breaks off, break ours off too. Ending it cleanly
    // would make half an answer look like a whole one.
    const breakReply = (why: "upstream_broke" | "upstream_idle_timeout") => {
      if (clientLeft || res.writableFinished || state.error !== undefined) return;
      state.error = why;
      provider.breaker.onFailure();
      upstreamReq.destroy();
      res.destroy();
    };
    const idleTimer = setTimeout(() => {
      // A client that reads slowly pauses the provider's stream; that is not the provider going quiet.
      if (res.writableNeedDrain) idleTimer.refresh();
      else breakReply("upstream_idle_timeout");
    }, this.#settings.idleTimeoutMs);

    res.on("close", () => {
      clearTimeout(idleTimer);
      if (res.writableFinished || state.error !== undefined) return;
      // The client went away mid-reply. Stop the provider too: an abandoned stream still costs tokens.
      // That says nothing about the provider, so its breaker hears neither success nor failure.
      clientLeft = true;
      provider.breaker.release();
      upstreamReq.destroy();
    });

    // A provider can name extra headers in "Connection" that are meant for this hop only.
    const namedInConnection = new Set(
      String(upstreamRes.headers.connection ?? "")
        .split(",")
        .map((name) => name.trim().toLowerCase()),
    );
    const responseHeaders: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (value === undefined || HOP_BY_HOP_HEADERS.has(name) || namedInConnection.has(name)) continue;
      responseHeaders[name] = value;
    }
    // With masking, the reply is rewritten on its way to the client, so its length changes.
    const unmask = state.unmask !== undefined && state.unmask.size > 0 ? state.unmask : undefined;
    const isStream = String(upstreamRes.headers["content-type"] ?? "").startsWith("text/event-stream");
    if (unmask !== undefined) delete responseHeaders["content-length"];
    // A whole reply being unmasked is sent at the end, with its new length; everything else starts now,
    // so a stream starts as early as the provider's does.
    const sendHeadersNow = unmask === undefined || isStream;
    if (sendHeadersNow) {
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      res.flushHeaders();
    }
    // Registered before the reply is piped on, so the counts are known before the client's reply closes.
    if (usageReader !== undefined) upstreamRes.on("end", () => (state.usage = usageReader.result()));
    // Keep a copy of a complete, uncompressed 200 reply for the cache, if it is small enough.
    const capture = state.capture;
    if (capture !== undefined && status === 200 && upstreamRes.headers["content-encoding"] === undefined) {
      const chunks: Buffer[] = [];
      let size = 0;
      upstreamRes.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= this.#maxCacheEntryBytes) chunks.push(chunk);
        else chunks.length = 0;
      });
      upstreamRes.on("end", () => {
        // Only a reply that reported its usage is known to have completed properly. A 200 stream can
        // still carry an error event, and such a stream must not be replayed for an hour.
        if (size > this.#maxCacheEntryBytes || state.usage === undefined) return;
        capture({
          body: Buffer.concat(chunks),
          contentType: String(upstreamRes.headers["content-type"] ?? "application/octet-stream"),
          usage: state.usage,
        });
      });
    }
    upstreamRes.on("data", (chunk: Buffer) => {
      idleTimer.refresh();
      usageReader?.push(chunk);
    });
    if (unmask === undefined) {
      upstreamRes.pipe(res);
    } else if (isStream) {
      const unmasker = new SseUnmasker(unmask, surface);
      upstreamRes.on("data", (chunk: Buffer) => {
        const out = unmasker.push(chunk);
        // The same backpressure pipe() would apply: pause the provider while the client catches up.
        if (out.length > 0 && !res.write(out)) {
          upstreamRes.pause();
          res.once("drain", () => upstreamRes.resume());
        }
      });
      upstreamRes.on("end", () => res.end(unmasker.end()));
    } else {
      const chunks: Buffer[] = [];
      upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
      upstreamRes.on("end", () => {
        const body = unmaskBody(
          Buffer.concat(chunks),
          String(upstreamRes.headers["content-type"] ?? ""),
          unmask,
        );
        res.writeHead(upstreamRes.statusCode ?? 502, { ...responseHeaders, "content-length": body.length });
        res.end(body);
      });
    }
    upstreamRes.on("error", () => breakReply("upstream_broke"));
    // A reply counts as a success for the breaker only once it has arrived in full. Counting it at
    // the headers would reset the failure count every time, so a provider whose replies always
    // break off halfway would never be cut off.
    // An error answer relayed because retries ran out was already counted when it arrived.
    if (!RETRYABLE_STATUSES.has(status)) {
      upstreamRes.on("end", () => provider.breaker.onSuccess());
    }
    upstreamRes.on("close", () => {
      clearTimeout(idleTimer);
      if (!upstreamRes.complete) breakReply("upstream_broke");
    });
    upstreamReq.on("error", () => breakReply("upstream_broke"));
  }
}
