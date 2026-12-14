import http, {
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { CircuitBreaker } from "./breaker.ts";
import type { GatewayConfig, ResilienceConfig, UpstreamName, UpstreamTarget } from "./config.ts";
import { sendError } from "./errors.ts";
import { RetryBudget } from "./retry-budget.ts";

/** What the access log needs to know about one request. */
export interface RequestState {
  keyId: string | undefined;
  /** Requests sent to providers for this one client request. */
  attempts: number;
  /** The provider that produced the final answer, or the last one tried. */
  target: string | undefined;
  /** Set when the gateway cut a reply short because of the provider. */
  error: "upstream_broke" | "upstream_idle_timeout" | undefined;
}

/**
 * Request headers that are passed on. Everything else a client sends (cookies,
 * forwarding headers, its own credential) stops here.
 */
const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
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
  | { kind: "client_left" };

/** Seconds or an HTTP date, as milliseconds from now. Missing or unreadable means no wait. */
function retryAfterMs(header: string | undefined): number {
  if (header === undefined) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

/**
 * Sends requests to providers and relays their replies. Owns everything that
 * outlives a single request: connection pools, circuit breakers and the retry budget.
 */
export class Forwarder {
  readonly #providers: Record<UpstreamName, Provider[]>;
  readonly #settings: ResilienceConfig;
  readonly #budget: RetryBudget;
  readonly #env: Record<string, string | undefined>;

  constructor(config: GatewayConfig, env: Record<string, string | undefined>) {
    this.#settings = config.resilience;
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
        if (wait > 0) await sleep(wait);
        if (res.destroyed) {
          provider.breaker.release();
          return;
        }
      }
      triesOn.set(provider, previousTries + 1);
      state.attempts++;
      state.target = provider.target.name;

      let outcome = await this.#attempt(provider, req, res, surface, url, body);
      if (outcome.kind === "failed" && outcome.deadPooledConnection) {
        // A reused connection failed before any answer: almost always the provider closed it
        // while idle, just as it was picked. Try once more on a fresh one, free of charge.
        outcome = await this.#attempt(provider, req, res, surface, url, body);
      }

      if (outcome.kind === "client_left") {
        provider.breaker.release();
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
        if (status === 429) {
          // Busy, not broken: it says nothing about the provider's health.
          provider.breaker.release();
          const waitMs = retryAfterMs(outcome.upstreamRes.headers["retry-after"]);
          if (waitMs > this.#settings.maxRetryAfterMs) excluded.add(provider);
          else notBefore.set(provider, performance.now() + waitMs);
        } else {
          provider.breaker.onFailure();
        }
        const next = nextProvider();
        if (next !== undefined) {
          // Read and drop this answer so its connection can be reused.
          outcome.upstreamRes.resume();
          provider = next;
          continue;
        }
      } else {
        provider.breaker.onSuccess();
      }
      this.#relay(provider, outcome.upstreamReq, outcome.upstreamRes, res, state);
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
      // destination is always the configured provider whatever the client sent.
      const target = new URL(provider.target.baseUrl + url.pathname + url.search);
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
      let settled = false;
      const settle = (attempt: Attempt) => {
        if (settled) return;
        settled = true;
        clearTimeout(firstByteTimer);
        clearTimeout(connectTimer);
        res.off("close", onClientGone);
        resolve(attempt);
      };
      const giveUp = (reason: "unreachable" | "timeout") => {
        settle({ kind: "failed", reason, deadPooledConnection: false });
        upstreamReq.destroy();
      };
      // Nothing has been written to the client yet, so a closed response means the client left.
      const onClientGone = () => {
        settle({ kind: "client_left" });
        upstreamReq.destroy();
      };
      res.once("close", onClientGone);

      // Counts from now, so time spent waiting for a free pooled connection counts too.
      const firstByteTimer = setTimeout(() => giveUp("timeout"), this.#settings.firstByteTimeoutMs);
      upstreamReq.on("socket", (socket) => {
        if (!socket.connecting) return;
        connectTimer = setTimeout(() => giveUp("unreachable"), this.#settings.connectTimeoutMs);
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
  ): void {
    let clientLeft = false;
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
      clientLeft = true;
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
    res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
    // Send the headers now rather than with the first chunk, so a stream starts as early as the provider's does.
    res.flushHeaders();
    upstreamRes.on("data", () => idleTimer.refresh());
    upstreamRes.pipe(res);
    upstreamRes.on("error", () => breakReply("upstream_broke"));
    upstreamRes.on("close", () => {
      clearTimeout(idleTimer);
      if (!upstreamRes.complete) breakReply("upstream_broke");
    });
    upstreamReq.on("error", () => breakReply("upstream_broke"));
  }
}
