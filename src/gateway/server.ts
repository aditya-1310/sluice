import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { KeyStore } from "./auth.ts";
import type { GatewayConfig, UpstreamName } from "./config.ts";
import { sendError } from "./errors.ts";
import { Forwarder, type RequestState } from "./forward.ts";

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
    const state: RequestState = { keyId: undefined, attempts: 0, target: undefined, error: undefined };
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
    await forwarder.forward(req, res, state, route.upstream, url, body);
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
      }),
  };
}
