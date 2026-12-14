import { readFileSync } from "node:fs";
import { asObject, isInteger, rejectUnknownKeys, requireThat } from "../validate.ts";

export type UpstreamName = "openai" | "anthropic";

export interface UpstreamConfig {
  /** Where requests for this surface are sent, without a trailing slash. May include a path prefix. */
  baseUrl: string;
  /** Name of the environment variable holding the provider key, or null to send no credential. */
  apiKeyEnv: string | null;
}

/** A client key the gateway accepts. Only its hash is ever written to a config file. */
export interface KeyConfig {
  id: string;
  sha256: string;
}

export interface GatewayConfig {
  listen: { host: string; port: number };
  upstreams: Record<UpstreamName, UpstreamConfig>;
  keys: KeyConfig[];
  /** Larger request bodies are refused with 413. */
  maxBodyBytes: number;
  /** Write one JSON line per request to standard output. */
  accessLog: boolean;
}

const defaultUpstreams: Record<UpstreamName, UpstreamConfig> = {
  openai: { baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" },
  anthropic: { baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
};

function checkUpstream(raw: unknown, name: UpstreamName): UpstreamConfig {
  const input = asObject(raw, `upstreams.${name}`);
  rejectUnknownKeys(input, ["baseUrl", "apiKeyEnv"], `upstreams.${name}`);
  const { baseUrl, apiKeyEnv } = { ...defaultUpstreams[name], ...input };
  requireThat(typeof baseUrl === "string", `upstreams.${name}.baseUrl`, "must be a URL");
  let parsed: URL | undefined;
  try {
    parsed = new URL(baseUrl);
  } catch {
    // reported below
  }
  // Request paths are appended to the base URL, so it may carry a path prefix but nothing
  // that would swallow or redirect them: no query, no fragment, no credentials.
  requireThat(
    parsed !== undefined &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      !baseUrl.includes("?") &&
      !baseUrl.includes("#"),
    `upstreams.${name}.baseUrl`,
    "must be http(s)://host[:port][/path] with no query, fragment or credentials",
  );
  requireThat(
    apiKeyEnv === null || (typeof apiKeyEnv === "string" && apiKeyEnv !== ""),
    `upstreams.${name}.apiKeyEnv`,
    "must be the name of an environment variable, or null",
  );
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKeyEnv };
}

function checkKeys(raw: unknown): KeyConfig[] {
  requireThat(Array.isArray(raw), "keys", "must be a list");
  const ids = new Set<string>();
  const hashes = new Set<string>();
  return raw.map((entry, i) => {
    const key = asObject(entry, `keys[${i}]`);
    // An unknown field here is most likely someone pasting the key itself next to its hash.
    rejectUnknownKeys(key, ["id", "sha256"], `keys[${i}]`);
    const { id, sha256 } = key;
    requireThat(typeof id === "string" && id !== "", `keys[${i}].id`, "must be a non-empty string");
    requireThat(
      typeof sha256 === "string" && /^[0-9a-fA-F]{64}$/.test(sha256),
      `keys[${i}].sha256`,
      "must be the 64-character hex SHA-256 of the key, not the key itself",
    );
    requireThat(!ids.has(id), `keys[${i}].id`, `is a duplicate of an earlier key id "${id}"`);
    ids.add(id);
    const hash = sha256.toLowerCase();
    requireThat(!hashes.has(hash), `keys[${i}].sha256`, "is a duplicate: two ids cannot share one key");
    hashes.add(hash);
    return { id, sha256: hash };
  });
}

/** Fills in defaults and rejects settings that cannot work. */
export function validateConfig(raw: unknown): GatewayConfig {
  const input = asObject(raw, "config");
  rejectUnknownKeys(input, ["listen", "upstreams", "keys", "maxBodyBytes", "accessLog"], "config");

  const listen = asObject(input.listen ?? {}, "listen");
  rejectUnknownKeys(listen, ["host", "port"], "listen");
  const { host = "127.0.0.1", port = 8080 } = listen;
  requireThat(typeof host === "string" && host !== "", "listen.host", "must be a non-empty string");
  // Port 0 asks the operating system for any free port.
  requireThat(isInteger(port) && port >= 0 && port <= 65_535, "listen.port", "must be between 0 and 65535");

  const upstreamsInput = asObject(input.upstreams ?? {}, "upstreams");
  rejectUnknownKeys(upstreamsInput, ["openai", "anthropic"], "upstreams");

  const { maxBodyBytes = 10 * 1024 * 1024, accessLog = true } = input;
  requireThat(
    isInteger(maxBodyBytes) && maxBodyBytes >= 1,
    "maxBodyBytes",
    "must be a whole number, 1 or more",
  );
  requireThat(typeof accessLog === "boolean", "accessLog", "must be true or false");

  return {
    listen: { host, port },
    upstreams: {
      openai: checkUpstream(upstreamsInput.openai ?? {}, "openai"),
      anthropic: checkUpstream(upstreamsInput.anthropic ?? {}, "anthropic"),
    },
    keys: checkKeys(input.keys ?? []),
    maxBodyBytes,
    accessLog,
  };
}

export function loadConfig(path: string): GatewayConfig {
  return validateConfig(JSON.parse(readFileSync(path, "utf8")));
}
