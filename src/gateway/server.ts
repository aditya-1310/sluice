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

/** Errors the gateway itself produces, as opposed to ones it relays from a provider. */
const GATEWAY_ERRORS = {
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
 * Reads the whole request body, or returns undefined when it is over the limit.
 * Past the limit it keeps reading but stops storing, because a client only
 * sees the 413 if its upload is allowed to finish.
 */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  return size > limit ? undefined : Buffer.concat(chunks);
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
    upstream: UpstreamName,
    url: URL,
    body: Buffer,
  ): void {
    const { baseUrl, apiKeyEnv } = config.upstreams[upstream];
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
      if (res.writableFinished) return;
      // The client went away mid-reply. Stop the provider too: an abandoned stream still costs tokens.
      clientLeft = true;
      upstreamReq.destroy();
    });

    upstreamReq.on("response", (upstreamRes) => {
      const responseHeaders: OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !HOP_BY_HOP_HEADERS.has(name)) responseHeaders[name] = value;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      // Send the headers now rather than with the first chunk, so a stream starts as early as the provider's does.
      res.flushHeaders();
      upstreamRes.pipe(res);
      // If the provider's reply breaks off, break ours off too. Ending it cleanly
      // would make half an answer look like a whole one.
      upstreamRes.on("error", () => res.destroy());
      upstreamRes.on("close", () => {
        if (!upstreamRes.complete) res.destroy();
      });
    });
    upstreamReq.on("error", () => {
      if (clientLeft) return;
      if (res.headersSent) res.destroy();
      else sendError(res, upstream, "upstream_unreachable", "the provider could not be reached");
    });
    upstreamReq.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://gateway");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
      return;
    }

    const startedAt = performance.now();
    const route = ROUTES[url.pathname];
    const surface = route?.upstream ?? "openai";
    let keyId: string | undefined;
    if (config.accessLog) {
      res.on("close", () => {
        log(
          JSON.stringify({
            time: new Date().toISOString(),
            key: keyId ?? null,
            method: req.method,
            path: url.pathname,
            upstream: route?.upstream ?? null,
            // 499: the client closed the connection before the reply was complete.
            status: res.writableFinished ? res.statusCode : 499,
            ms: Math.round((performance.now() - startedAt) * 100) / 100,
            requestId: req.headers["x-request-id"] ?? null,
          }),
        );
      });
    }

    if (route === undefined) {
      sendError(res, surface, "not_found", `no route for ${url.pathname}`);
      return;
    }
    if (req.method !== route.method) {
      sendError(res, surface, "method_not_allowed", `use ${route.method}`, { allow: route.method });
      return;
    }
    keyId = keys.authenticate(req.headers);
    if (keyId === undefined) {
      sendError(res, surface, "invalid_api_key", "missing or invalid API key");
      return;
    }

    const tooLarge = () =>
      sendError(res, surface, "request_too_large", `request body is over ${config.maxBodyBytes} bytes`);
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
    forward(req, res, route.upstream, url, body);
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
