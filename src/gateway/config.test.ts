import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.ts";

const sha = "a".repeat(64);

test("an empty config gets working defaults", () => {
  assert.deepEqual(validateConfig({}), {
    listen: { host: "127.0.0.1", port: 8080 },
    upstreams: {
      openai: [{ name: "openai", baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" }],
      anthropic: [
        { name: "anthropic", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
      ],
    },
    keys: [],
    maxBodyBytes: 10 * 1024 * 1024,
    accessLog: true,
    ledgerPath: null,
    prices: {},
    cache: {
      exact: false,
      semantic: null,
      ttlMs: 3_600_000,
      maxBytes: 64 * 1024 * 1024,
      maxEntryBytes: 1024 * 1024,
      maxVectors: 20_000,
    },
    pii: { mask: [] },
    maxConnections: 10_000,
    maxSocketsPerUpstream: 512,
    resilience: {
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
    },
  });
});

test("given values replace the defaults, one upstream at a time", () => {
  const config = validateConfig({
    listen: { port: 9090 },
    upstreams: { openai: { baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null } },
    keys: [{ id: "bench", sha256: sha }],
    maxBodyBytes: 1024,
    accessLog: false,
  });
  assert.deepEqual(config.listen, { host: "127.0.0.1", port: 9090 });
  assert.deepEqual(config.upstreams.openai, [
    { name: "openai", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null },
  ]);
  assert.equal(config.upstreams.anthropic[0]?.baseUrl, "https://api.anthropic.com");
  assert.deepEqual(config.keys, [{ id: "bench", sha256: sha, rpm: null, tpm: null }]);
  assert.equal(config.maxBodyBytes, 1024);
  assert.equal(config.accessLog, false);
});

test("a trailing slash on a base URL is dropped", () => {
  const config = validateConfig({ upstreams: { openai: { baseUrl: "http://127.0.0.1:9000/proxy/" } } });
  assert.equal(config.upstreams.openai[0]?.baseUrl, "http://127.0.0.1:9000/proxy");
});

test("mistakes are reported by field", () => {
  assert.throws(() => validateConfig({ listen: { port: 70_000 } }), /port/);
  assert.throws(() => validateConfig({ upstreams: { openai: { baseUrl: "ftp://x" } } }), /baseUrl/);
  assert.throws(() => validateConfig({ upstreams: { gemini: {} } }), /gemini/);
  assert.throws(() => validateConfig({ maxBodyBytes: 0 }), /maxBodyBytes/);
  assert.throws(() => validateConfig({ accessLog: "yes" }), /accessLog/);
  assert.throws(() => validateConfig({ kees: [] }), /kees/);
  assert.throws(() => validateConfig([]), /object/);
});

test("a key entry must be an id and a SHA-256, never the key itself", () => {
  assert.throws(() => validateConfig({ keys: [{ id: "a", sha256: "sk-sluice-plaintext" }] }), /sha256/);
  assert.throws(() => validateConfig({ keys: [{ id: "", sha256: sha }] }), /id/);
  assert.throws(() => validateConfig({ keys: [{ id: "a", sha256: sha, key: "sk-oops" }] }), /key/);
  assert.throws(
    () =>
      validateConfig({
        keys: [
          { id: "a", sha256: sha },
          { id: "a", sha256: "b".repeat(64) },
        ],
      }),
    /duplicate/,
  );
  assert.deepEqual(validateConfig({ keys: [{ id: "a", sha256: sha.toUpperCase() }] }).keys, [
    { id: "a", sha256: sha, rpm: null, tpm: null },
  ]);
});

test("a base URL must be a plain origin with an optional path", () => {
  for (const bad of ["https://h?x=1", "http://h#frag", "http://user:pw@h", "http://h:99999", "http://a b"]) {
    assert.throws(() => validateConfig({ upstreams: { openai: { baseUrl: bad } } }), /baseUrl/, bad);
  }
});

test("two ids cannot share one key", () => {
  assert.throws(
    () =>
      validateConfig({
        keys: [
          { id: "a", sha256: sha },
          { id: "b", sha256: sha },
        ],
      }),
    /duplicate/,
  );
});

test("a surface can have a list of providers, tried in order", () => {
  const config = validateConfig({
    upstreams: {
      openai: [
        { name: "primary", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null },
        { name: "backup", baseUrl: "http://127.0.0.1:9001", apiKeyEnv: "BACKUP_KEY" },
      ],
    },
  });
  assert.deepEqual(
    config.upstreams.openai.map((t) => t.name),
    ["primary", "backup"],
  );
  assert.equal(config.upstreams.openai[1]?.apiKeyEnv, "BACKUP_KEY");
  assert.throws(() => validateConfig({ upstreams: { openai: [] } }), /at least one/);
  assert.throws(
    () =>
      validateConfig({
        upstreams: {
          openai: [
            { name: "x", baseUrl: "http://a" },
            { name: "x", baseUrl: "http://b" },
          ],
        },
      }),
    /duplicate/,
  );
  assert.throws(() => validateConfig({ upstreams: { openai: [{ baseUrl: "http://a" }] } }), /name/);
});

test("resilience settings are checked", () => {
  assert.equal(validateConfig({ resilience: { maxAttempts: 1 } }).resilience.maxAttempts, 1);
  assert.throws(() => validateConfig({ resilience: { maxAttempts: 0 } }), /maxAttempts/);
  assert.throws(() => validateConfig({ resilience: { firstByteTimeoutMs: -1 } }), /firstByteTimeoutMs/);
  assert.throws(() => validateConfig({ resilience: { retryBudgetRatio: 2 } }), /retryBudgetRatio/);
  assert.throws(() => validateConfig({ resilience: { retries: 3 } }), /retries/);
  assert.throws(() => validateConfig({ maxSocketsPerUpstream: 0 }), /maxSocketsPerUpstream/);
});

test("keys may carry rate limits; prices and the ledger path are checked", () => {
  const config = validateConfig({
    keys: [{ id: "a", sha256: sha, rpm: 60, tpm: 100_000 }],
    ledgerPath: "usage.jsonl",
    prices: { "model-x": { input: 2.5, output: 10, cachedInput: 0.25 } },
  });
  assert.deepEqual(config.keys[0], { id: "a", sha256: sha, rpm: 60, tpm: 100_000 });
  assert.equal(config.ledgerPath, "usage.jsonl");
  assert.deepEqual(config.prices["model-x"], { input: 2.5, output: 10, cachedInput: 0.25 });
  assert.throws(() => validateConfig({ keys: [{ id: "a", sha256: sha, rpm: 0 }] }), /rpm/);
  assert.throws(() => validateConfig({ keys: [{ id: "a", sha256: sha, tpm: 1.5 }] }), /tpm/);
  assert.throws(() => validateConfig({ prices: { m: { input: -1, output: 1 } } }), /input/);
  assert.throws(() => validateConfig({ prices: { m: { input: 1 } } }), /output/);
  assert.throws(() => validateConfig({ prices: { m: { input: 1, output: 1, discount: 2 } } }), /discount/);
  assert.throws(() => validateConfig({ ledgerPath: "" }), /ledgerPath/);
});

test("cache settings are checked", () => {
  const config = validateConfig({
    cache: { exact: true, semantic: { embeddings: { baseUrl: "http://127.0.0.1:9000/", model: "e" } } },
  });
  assert.equal(config.cache.exact, true);
  assert.deepEqual(config.cache.semantic, {
    embeddings: { baseUrl: "http://127.0.0.1:9000", model: "e", apiKeyEnv: null },
    threshold: 0.95,
  });
  assert.throws(() => validateConfig({ cache: { exact: "yes" } }), /cache.exact/);
  assert.throws(
    () =>
      validateConfig({
        cache: { semantic: { embeddings: { baseUrl: "http://x", model: "e" }, threshold: 1.5 } },
      }),
    /threshold/,
  );
  assert.throws(() => validateConfig({ cache: { semantic: { embeddings: { model: "e" } } } }), /baseUrl/);
  assert.throws(() => validateConfig({ cache: { ttl: 5 } }), /ttl/);
});

test("a cache entry cannot be larger than the whole cache", () => {
  assert.throws(
    () => validateConfig({ cache: { exact: true, maxBytes: 1000, maxEntryBytes: 2000 } }),
    /maxEntryBytes/,
  );
});

test("pii settings are checked", () => {
  assert.deepEqual(validateConfig({}).pii, { mask: [] });
  assert.deepEqual(validateConfig({ pii: { mask: ["email", "card"] } }).pii, { mask: ["email", "card"] });
  assert.throws(() => validateConfig({ pii: { mask: ["names"] } }), /pii.mask/);
  assert.throws(() => validateConfig({ pii: { mask: "email" } }), /pii.mask/);
});
