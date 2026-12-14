/** Shared pieces for the gateway tests. Not a test file itself. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after } from "node:test";
import { generateKey } from "./auth.ts";
import { validateConfig } from "./config.ts";
import { type Gateway, startGateway } from "./server.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});
export const onCleanup = (cleanup: () => Promise<void> | void) => cleanups.push(cleanup);

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
export type Reply = (res: http.ServerResponse, seen: Seen, index: number) => void;

export interface FakeUpstream {
  url: string;
  seen: Seen[];
  server: http.Server;
}

/** A stand-in provider that records what reaches it. `index` counts requests from 0. */
export async function upstream(reply: Reply): Promise<FakeUpstream> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const entry = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks),
    };
    seen.push(entry);
    reply(res, entry, seen.length - 1);
  });
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onCleanup(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

/** An address where nothing is listening. */
export async function deadAddress(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

export const json = (
  res: http.ServerResponse,
  body: unknown,
  status = 200,
  headers: http.OutgoingHttpHeaders = {},
) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

export interface Rig {
  gateway: Gateway;
  key: string;
  logs: string[];
  post(path?: string, init?: { body?: string; signal?: AbortSignal }): Promise<Response>;
  /** Parsed access-log lines. */
  logLines(): Record<string, unknown>[];
}

export async function gatewayFor(
  config: Record<string, unknown>,
  env: Record<string, string> = {},
  /** Extra fields for the test key's config entry, such as rate limits. */
  keyExtras: Record<string, unknown> = {},
): Promise<Rig> {
  const { key, sha256 } = generateKey();
  const logs: string[] = [];
  const gateway = await startGateway(
    validateConfig({ listen: { port: 0 }, keys: [{ id: "tester", sha256, ...keyExtras }], ...config }),
    { env, log: (line) => logs.push(line) },
  );
  onCleanup(() => gateway.close());
  return {
    gateway,
    key,
    logs,
    post: (path = "/v1/chat/completions", init = {}) =>
      fetch(`${gateway.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "x-api-key": key },
        body: init.body ?? "{}",
        signal: init.signal,
      }),
    logLines: () => logs.map((line) => JSON.parse(line)),
  };
}

export async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}
