import { readFileSync } from "node:fs";
import { asObject, isInteger, isNumber, rejectUnknownKeys, requireThat } from "../validate.ts";
import { PII_KINDS, type PiiKind } from "./pii.ts";

export type UpstreamName = "openai" | "anthropic";

/** One provider. A surface has one or more, tried in order. */
export interface UpstreamTarget {
  /** Identifies the provider in the access log and keeps its circuit breaker apart from the others. */
  name: string;
  /** Where requests are sent, without a trailing slash. May include a path prefix. */
  baseUrl: string;
  /** Name of the environment variable holding the provider key, or null to send no credential. */
  apiKeyEnv: string | null;
}

/** A client key the gateway accepts. Only its hash is ever written to a config file. */
export interface KeyConfig {
  id: string;
  sha256: string;
  /** Requests per minute, or null for no limit. */
  rpm: number | null;
  /** Tokens per minute, or null for no limit. */
  tpm: number | null;
}

/** Dollars per million tokens. Cache prices default to the input price. */
export interface ModelPrice {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite?: number;
}

/** See docs/adr/0006-cache.md. */
export interface CacheConfig {
  /** Serve identical requests from the cache. */
  exact: boolean;
  /** Serve near-identical requests from the cache, or null for no semantic cache. */
  semantic: {
    embeddings: { baseUrl: string; model: string; apiKeyEnv: string | null };
    /** Lowest cosine similarity that counts as the same question. */
    threshold: number;
  } | null;
  ttlMs: number;
  maxBytes: number;
  maxEntryBytes: number;
  /** Most embedding vectors kept for the semantic cache, across all scopes. */
  maxVectors: number;
}

/** See docs/adr/0004-resilience.md for what each setting is for. */
export interface ResilienceConfig {
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
  /** Tries per request, the first one included. */
  maxAttempts: number;
  backoffBaseMs: number;
  /** A Retry-After longer than this is not waited out. */
  maxRetryAfterMs: number;
  retryBudgetRatio: number;
  retryBudgetMinPerSecond: number;
  retryBudgetMax: number;
  /** Failures in a row that open a provider's breaker. 0 turns breakers off. */
  breakerFailureThreshold: number;
  breakerOpenMs: number;
}

export const defaultResilience: ResilienceConfig = {
  connectTimeoutMs: 5000,
  firstByteTimeoutMs: 60_000,
  idleTimeoutMs: 60_000,
  maxAttempts: 3,
  backoffBaseMs: 50,
  maxRetryAfterMs: 2000,
  retryBudgetRatio: 0.1,
  retryBudgetMinPerSecond: 10,
  retryBudgetMax: 100,
  breakerFailureThreshold: 5,
  breakerOpenMs: 10_000,
};

export interface GatewayConfig {
  listen: { host: string; port: number };
  upstreams: Record<UpstreamName, UpstreamTarget[]>;
  keys: KeyConfig[];
  /** Larger request bodies are refused with 413. */
  maxBodyBytes: number;
  /** Write one JSON line per request to standard output. */
  accessLog: boolean;
  /** Client connections the gateway accepts at once. */
  maxConnections: number;
  /** Connections the gateway opens to any one provider at once. Further requests wait their turn. */
  maxSocketsPerUpstream: number;
  resilience: ResilienceConfig;
  /** Where the usage ledger is appended, or null for no ledger. */
  ledgerPath: string | null;
  /** Prices by model name, used when reporting costs from the ledger. */
  prices: Record<string, ModelPrice>;
  cache: CacheConfig;
  /** Kinds of personal data to mask before a request leaves the gateway (docs/adr/0007-pii-masking.md). */
  pii: { mask: PiiKind[] };
}

const defaultUpstreams: Record<UpstreamName, Omit<UpstreamTarget, "name">> = {
  openai: { baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" },
  anthropic: { baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
};

function checkTarget(
  raw: unknown,
  surface: UpstreamName,
  field: string,
  defaultName?: string,
): UpstreamTarget {
  const input = asObject(raw, field);
  rejectUnknownKeys(input, ["name", "baseUrl", "apiKeyEnv"], field);
  const { name = defaultName, baseUrl, apiKeyEnv } = { ...defaultUpstreams[surface], ...input };
  requireThat(
    typeof name === "string" && /^[A-Za-z0-9_.-]+$/.test(name),
    `${field}.name`,
    "must be letters, digits, '.', '_' or '-'",
  );
  requireThat(typeof baseUrl === "string", `${field}.baseUrl`, "must be a URL");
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
    `${field}.baseUrl`,
    "must be http(s)://host[:port][/path] with no query, fragment or credentials",
  );
  requireThat(
    apiKeyEnv === null || (typeof apiKeyEnv === "string" && apiKeyEnv !== ""),
    `${field}.apiKeyEnv`,
    "must be the name of an environment variable, or null",
  );
  return { name, baseUrl: baseUrl.replace(/\/+$/, ""), apiKeyEnv };
}

/** A surface takes one provider (an object, named after the surface) or a list of named providers. */
function checkSurface(raw: unknown, surface: UpstreamName): UpstreamTarget[] {
  if (!Array.isArray(raw)) return [checkTarget(raw, surface, `upstreams.${surface}`, surface)];
  requireThat(raw.length > 0, `upstreams.${surface}`, "must list at least one provider");
  return raw.map((entry, i) => checkTarget(entry, surface, `upstreams.${surface}[${i}]`));
}

function checkPrices(raw: unknown): Record<string, ModelPrice> {
  const input = asObject(raw, "prices");
  const prices: Record<string, ModelPrice> = {};
  for (const [model, value] of Object.entries(input)) {
    requireThat(model !== "__proto__", "prices", "cannot have a model named __proto__");
    const price = asObject(value, `prices.${model}`);
    rejectUnknownKeys(price, ["input", "output", "cachedInput", "cacheWrite"], `prices.${model}`);
    const checked: Record<string, number> = {};
    for (const field of ["input", "output", "cachedInput", "cacheWrite"] as const) {
      const amount = price[field];
      if (amount === undefined && (field === "cachedInput" || field === "cacheWrite")) continue;
      requireThat(
        isNumber(amount) && amount >= 0,
        `prices.${model}.${field}`,
        "must be dollars per million tokens, 0 or more",
      );
      checked[field] = amount;
    }
    prices[model] = checked as unknown as ModelPrice;
  }
  return prices;
}

function checkResilience(raw: unknown): ResilienceConfig {
  const input = asObject(raw, "resilience");
  rejectUnknownKeys(input, Object.keys(defaultResilience), "resilience");
  const r: Record<string, unknown> = { ...defaultResilience, ...input };
  const atLeast = (field: keyof ResilienceConfig, min: number, integer = true) => {
    const value = r[field];
    requireThat(
      (integer ? isInteger(value) : isNumber(value)) && (value as number) >= min,
      `resilience.${field}`,
      `must be ${integer ? "a whole number" : "a number"}, ${min} or more`,
    );
    return value as number;
  };
  const ratio = r.retryBudgetRatio;
  requireThat(
    isNumber(ratio) && ratio >= 0 && ratio <= 1,
    "resilience.retryBudgetRatio",
    "must be between 0 and 1",
  );
  return {
    connectTimeoutMs: atLeast("connectTimeoutMs", 1),
    firstByteTimeoutMs: atLeast("firstByteTimeoutMs", 1),
    idleTimeoutMs: atLeast("idleTimeoutMs", 1),
    maxAttempts: atLeast("maxAttempts", 1),
    backoffBaseMs: atLeast("backoffBaseMs", 0),
    maxRetryAfterMs: atLeast("maxRetryAfterMs", 0),
    retryBudgetRatio: ratio,
    retryBudgetMinPerSecond: atLeast("retryBudgetMinPerSecond", 0, false),
    retryBudgetMax: atLeast("retryBudgetMax", 0, false),
    breakerFailureThreshold: atLeast("breakerFailureThreshold", 0),
    breakerOpenMs: atLeast("breakerOpenMs", 0),
  };
}

function checkKeys(raw: unknown): KeyConfig[] {
  requireThat(Array.isArray(raw), "keys", "must be a list");
  const ids = new Set<string>();
  const hashes = new Set<string>();
  return raw.map((entry, i) => {
    const key = asObject(entry, `keys[${i}]`);
    // An unknown field here is most likely someone pasting the key itself next to its hash.
    rejectUnknownKeys(key, ["id", "sha256", "rpm", "tpm"], `keys[${i}]`);
    const { id, sha256, rpm = null, tpm = null } = key;
    for (const [field, value] of [
      ["rpm", rpm],
      ["tpm", tpm],
    ] as const) {
      requireThat(
        value === null || (isInteger(value) && value >= 1),
        `keys[${i}].${field}`,
        "must be a whole number, 1 or more, or null for no limit",
      );
    }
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
    return { id, sha256: hash, rpm: rpm as number | null, tpm: tpm as number | null };
  });
}

/** Fills in defaults and rejects settings that cannot work. */
export function validateConfig(raw: unknown): GatewayConfig {
  const input = asObject(raw, "config");
  rejectUnknownKeys(
    input,
    [
      "listen",
      "upstreams",
      "keys",
      "maxBodyBytes",
      "accessLog",
      "maxConnections",
      "maxSocketsPerUpstream",
      "resilience",
      "ledgerPath",
      "prices",
      "cache",
      "pii",
    ],
    "config",
  );

  const listen = asObject(input.listen ?? {}, "listen");
  rejectUnknownKeys(listen, ["host", "port"], "listen");
  const { host = "127.0.0.1", port = 8080 } = listen;
  requireThat(typeof host === "string" && host !== "", "listen.host", "must be a non-empty string");
  // Port 0 asks the operating system for any free port.
  requireThat(isInteger(port) && port >= 0 && port <= 65_535, "listen.port", "must be between 0 and 65535");

  const upstreamsInput = asObject(input.upstreams ?? {}, "upstreams");
  rejectUnknownKeys(upstreamsInput, ["openai", "anthropic"], "upstreams");

  const {
    maxBodyBytes = 10 * 1024 * 1024,
    accessLog = true,
    maxConnections = 10_000,
    maxSocketsPerUpstream = 512,
  } = input;
  requireThat(
    isInteger(maxBodyBytes) && maxBodyBytes >= 1,
    "maxBodyBytes",
    "must be a whole number, 1 or more",
  );
  requireThat(typeof accessLog === "boolean", "accessLog", "must be true or false");
  requireThat(
    isInteger(maxConnections) && maxConnections >= 1,
    "maxConnections",
    "must be a whole number, 1 or more",
  );
  requireThat(
    isInteger(maxSocketsPerUpstream) && maxSocketsPerUpstream >= 1,
    "maxSocketsPerUpstream",
    "must be a whole number, 1 or more",
  );

  const upstreams = {
    openai: checkSurface(upstreamsInput.openai ?? {}, "openai"),
    anthropic: checkSurface(upstreamsInput.anthropic ?? {}, "anthropic"),
  };
  const names = new Set<string>();
  for (const target of [...upstreams.openai, ...upstreams.anthropic]) {
    requireThat(!names.has(target.name), "upstreams", `has a duplicate provider name "${target.name}"`);
    names.add(target.name);
  }

  return {
    listen: { host, port },
    upstreams,
    keys: checkKeys(input.keys ?? []),
    maxBodyBytes,
    accessLog,
    maxConnections,
    maxSocketsPerUpstream,
    resilience: checkResilience(input.resilience ?? {}),
    ledgerPath: checkLedgerPath(input.ledgerPath ?? null),
    prices: checkPrices(input.prices ?? {}),
    cache: checkCache(input.cache ?? {}),
    pii: checkPii(input.pii ?? {}),
  };
}

function checkCache(raw: unknown): CacheConfig {
  const input = asObject(raw, "cache");
  rejectUnknownKeys(
    input,
    ["exact", "semantic", "ttlMs", "maxBytes", "maxEntryBytes", "maxVectors"],
    "cache",
  );
  const {
    exact = false,
    semantic = null,
    ttlMs = 3_600_000,
    maxBytes = 64 * 1024 * 1024,
    maxEntryBytes = 1024 * 1024,
    maxVectors = 20_000,
  } = input;
  requireThat(typeof exact === "boolean", "cache.exact", "must be true or false");
  for (const [field, value] of [
    ["ttlMs", ttlMs],
    ["maxBytes", maxBytes],
    ["maxEntryBytes", maxEntryBytes],
    ["maxVectors", maxVectors],
  ] as const) {
    requireThat(isInteger(value) && value >= 1, `cache.${field}`, "must be a whole number, 1 or more");
  }
  requireThat(
    (maxEntryBytes as number) <= (maxBytes as number),
    "cache.maxEntryBytes",
    "cannot be larger than cache.maxBytes",
  );
  let checkedSemantic: CacheConfig["semantic"] = null;
  if (semantic !== null) {
    const sem = asObject(semantic, "cache.semantic");
    rejectUnknownKeys(sem, ["embeddings", "threshold"], "cache.semantic");
    const { threshold = 0.95 } = sem;
    requireThat(
      isNumber(threshold) && threshold > 0 && threshold <= 1,
      "cache.semantic.threshold",
      "must be above 0 and at most 1",
    );
    const emb = asObject(sem.embeddings, "cache.semantic.embeddings");
    rejectUnknownKeys(emb, ["baseUrl", "model", "apiKeyEnv"], "cache.semantic.embeddings");
    const { baseUrl, model, apiKeyEnv = null } = emb;
    let parsed: URL | undefined;
    try {
      parsed = typeof baseUrl === "string" ? new URL(baseUrl) : undefined;
    } catch {
      // reported below
    }
    requireThat(
      parsed !== undefined &&
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.search === "" &&
        parsed.hash === "",
      "cache.semantic.embeddings.baseUrl",
      "must be http(s)://host[:port][/path]",
    );
    requireThat(
      typeof model === "string" && model !== "",
      "cache.semantic.embeddings.model",
      "must be a non-empty string",
    );
    requireThat(
      apiKeyEnv === null || (typeof apiKeyEnv === "string" && apiKeyEnv !== ""),
      "cache.semantic.embeddings.apiKeyEnv",
      "must be the name of an environment variable, or null",
    );
    checkedSemantic = {
      embeddings: { baseUrl: (baseUrl as string).replace(/\/+$/, ""), model, apiKeyEnv },
      threshold,
    };
  }
  return {
    exact,
    semantic: checkedSemantic,
    ttlMs: ttlMs as number,
    maxBytes: maxBytes as number,
    maxEntryBytes: maxEntryBytes as number,
    maxVectors: maxVectors as number,
  };
}

function checkPii(raw: unknown): { mask: PiiKind[] } {
  const input = asObject(raw, "pii");
  rejectUnknownKeys(input, ["mask"], "pii");
  const { mask = [] } = input;
  requireThat(
    Array.isArray(mask) && mask.every((kind) => (PII_KINDS as readonly unknown[]).includes(kind)),
    "pii.mask",
    `must be a list of: ${PII_KINDS.join(", ")}`,
  );
  return { mask: [...new Set(mask as PiiKind[])] };
}

function checkLedgerPath(raw: unknown): string | null {
  requireThat(
    raw === null || (typeof raw === "string" && raw !== ""),
    "ledgerPath",
    "must be a file path, or null",
  );
  return raw;
}

export function loadConfig(path: string): GatewayConfig {
  return validateConfig(JSON.parse(readFileSync(path, "utf8")));
}
