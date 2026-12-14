import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { KeyStore } from "./auth.ts";
import type { GatewayConfig, UpstreamName } from "./config.ts";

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

/** How far past the limit an upload is still read and thrown away, so that its sender gets to see the 413. */
const OVERSIZE_GRACE_BYTES = 1024 * 1024;

/** Errors the gateway itself produces, as opposed to ones it relays from a provider. */
const GATEWAY_ERRORS = {
  bad_request: { status: 400, openaiType: "invalid_request_error", anthropicType: "invalid_request_error" },
  invalid_api_key: {
    status: 401,
    openaiType: "invalid_request_error",
    anthropicType: "authentication_error",
  },
  not_found: { status: 404, openaiType: "invalid_request_error", anthropicType: "not_found_error" },
  method_not_allowed: {
    status: 405,
    openaiType: "invalid_request_error",
    anthropicType: "invalid_request_error",
  },
  request_too_large: { status: 413, openaiType: "invalid_request_error", anthropicType: "request_too_large" },
  upstream_unreachable: { status: 502, openaiType: "upstream_error", anthropicType: "api_error" },
} as const;
type GatewayErrorCode = keyof typeof GATEWAY_ERRORS;

/** Each provider's SDK expects errors in that provider's shape, so the gateway answers in kind. */
function sendError(
  res: ServerResponse,
  surface: UpstreamName,
  code: GatewayErrorCode,
  message: string,
  headers: OutgoingHttpHeaders = {},
): void {
  const { status, openaiType, anthropicType } = GATEWAY_ERRORS[code];
  const body =
    surface === "anthropic"
      ? { type: "error", error: { type: anthropicType, message } }
      : { error: { message, type: openaiType, code } };
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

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

/** What is known about one request while it is being handled. Only the access log reads it. */
interface RequestState {
  keyId: string | undefined;
  /** Set when the gateway itself cuts the reply short because the provider's reply broke. */
  upstreamBroke: boolean;
}

export async function startGateway(config: GatewayConfig, options: GatewayOptions = {}): Promise<Gateway> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const keys = new KeyStore(config.keys);
  // Connections to providers are kept open and reused between requests.
  const agents = {
    "http:": new http.Agent({ keepAlive: true }),
    "https:": new https.Agent({ keepAlive: true }),
  };

  /** Sends the request to the provider and pipes the reply back, without looking inside either. */
  function forward(
    req: IncomingMessage,
    res: ServerResponse,
    state: RequestState,
    upstream: UpstreamName,
    url: URL,
    body: Buffer,
  ): void {
    // The client may have gone while its upload was being read.
    if (res.destroyed) return;
    const { baseUrl, apiKeyEnv } = config.upstreams[upstream];
    // Built from the parsed path and query, never from the raw request line, so the
    // destination is always the configured provider whatever the client sent.
    const target = new URL(baseUrl + url.pathname + url.search);

    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && isForwardedRequestHeader(name)) headers[name] = value;
    }
    if (req.method !== "GET") headers["content-length"] = body.length;
    // The client's key ends here. The provider gets its own key, in its own header.
    const providerKey = apiKeyEnv === null ? undefined : env[apiKeyEnv];
    if (providerKey) {
      if (upstream === "anthropic") headers["x-api-key"] = providerKey;
      else headers.authorization = `Bearer ${providerKey}`;
    }

    const transport = target.protocol === "https:" ? https : http;
    const upstreamReq = transport.request(target, {
      method: req.method,
      headers,
      agent: agents[target.protocol as "http:" | "https:"],
    });

    let clientLeft = false;
    res.on("close", () => {
      if (res.writableFinished || state.upstreamBroke) return;
      // The client went away mid-reply. Stop the provider too: an abandoned stream still costs tokens.
      clientLeft = true;
      upstreamReq.destroy();
    });
    // If the provider's reply breaks off, break ours off too. Ending it cleanly
    // would make half an answer look like a whole one.
    const breakReply = () => {
      if (clientLeft || res.writableFinished) return;
      state.upstreamBroke = true;
      res.destroy();
    };

    upstreamReq.on("response", (upstreamRes) => {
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
      upstreamRes.pipe(res);
      upstreamRes.on("error", breakReply);
      upstreamRes.on("close", () => {
        if (!upstreamRes.complete) breakReply();
      });
    });
    upstreamReq.on("error", () => {
      if (clientLeft) return;
      if (res.headersSent) breakReply();
      else sendError(res, upstream, "upstream_unreachable", "the provider could not be reached");
    });
    upstreamReq.end(body);
  }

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
    const route = url === undefined ? undefined : ROUTES[url.pathname];
    const surface = route?.upstream ?? "openai";
    const state: RequestState = { keyId: undefined, upstreamBroke: false };
    if (config.accessLog) {
      res.on("close", () => {
        let error: string | null = null;
        if (state.upstreamBroke) error = "upstream_broke";
        else if (!res.writableFinished) error = "client_closed";
        log(
          JSON.stringify({
            time: new Date().toISOString(),
            key: state.keyId ?? null,
            method: req.method,
            path: url?.pathname ?? null,
            upstream: route?.upstream ?? null,
            // The status that was sent, or 0 if the connection ended before any was.
            status: res.headersSent ? res.statusCode : 0,
            // Why the reply did not complete, if it did not.
            error,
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
    forward(req, res, state, route.upstream, url, body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      // Reading the request failed, almost always because the client disconnected mid-upload.
      res.destroy();
    });
  });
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
        agents["http:"].destroy();
        agents["https:"].destroy();
      }),
  };
}
