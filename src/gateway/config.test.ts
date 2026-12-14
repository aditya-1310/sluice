import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.ts";

const sha = "a".repeat(64);

test("an empty config gets working defaults", () => {
  assert.deepEqual(validateConfig({}), {
    listen: { host: "127.0.0.1", port: 8080 },
    upstreams: {
      openai: { baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" },
      anthropic: { baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
    },
    keys: [],
    maxBodyBytes: 10 * 1024 * 1024,
    accessLog: true,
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
  assert.deepEqual(config.upstreams.openai, { baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null });
  assert.equal(config.upstreams.anthropic.baseUrl, "https://api.anthropic.com");
  assert.deepEqual(config.keys, [{ id: "bench", sha256: sha }]);
  assert.equal(config.maxBodyBytes, 1024);
  assert.equal(config.accessLog, false);
});

test("a trailing slash on a base URL is dropped", () => {
  const config = validateConfig({ upstreams: { openai: { baseUrl: "http://127.0.0.1:9000/proxy/" } } });
  assert.equal(config.upstreams.openai.baseUrl, "http://127.0.0.1:9000/proxy");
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
    { id: "a", sha256: sha },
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
