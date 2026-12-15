import assert from "node:assert/strict";
import { test } from "node:test";
import { hashKey } from "./auth.ts";
import { configFromEnv, withPort } from "./env-config.ts";

test("without live provider keys, falls back to the supplied local mock upstream", () => {
  const { config, usesMock } = configFromEnv(
    { PORT: "10000", SLUICE_CLIENT_KEY: "demo-secret" },
    "http://127.0.0.1:9999",
  );
  assert.equal(usesMock, true);
  assert.deepEqual(config.listen, { host: "0.0.0.0", port: 10000 });
  assert.deepEqual(config.upstreams.openai, [
    { name: "mock", baseUrl: "http://127.0.0.1:9999", apiKeyEnv: null },
  ]);
  assert.equal(config.keys[0]?.sha256, hashKey("demo-secret"));
  assert.equal(config.keys[0]?.rpm, 60);
  assert.equal(config.keys[0]?.tpm, 100_000);
});

test("live free-tier providers (Groq and Gemini) are wired in failover order when their keys are set", () => {
  const { config, usesMock } = configFromEnv(
    {
      GROQ_API_KEY: "gsk_test",
      GEMINI_API_KEY: "AIza_test",
      SLUICE_CLIENT_KEY_SHA256: "a".repeat(64),
      SLUICE_KEY_RPM: "120",
      SLUICE_PII_MASK: "email,card",
    },
    "http://127.0.0.1:9999",
  );
  assert.equal(usesMock, false);
  assert.deepEqual(config.upstreams.openai, [
    { name: "groq", baseUrl: "https://api.groq.com/openai", apiKeyEnv: "GROQ_API_KEY" },
    {
      name: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyEnv: "GEMINI_API_KEY",
    },
  ]);
  assert.equal(config.keys[0]?.sha256, "a".repeat(64));
  assert.equal(config.keys[0]?.rpm, 120);
  assert.deepEqual(config.pii.mask, ["email", "card"]);
});

test("refuses to start without a client key or hash so an open proxy is never exposed by mistake", () => {
  assert.throws(
    () => configFromEnv({ GROQ_API_KEY: "gsk_test" }, "http://127.0.0.1:9999"),
    /SLUICE_CLIENT_KEY/,
  );
});

test("PORT must be a real port number; an empty value means the default", () => {
  const port = (PORT: string | undefined) =>
    configFromEnv({ PORT, SLUICE_CLIENT_KEY: "k" }, "http://127.0.0.1:9").config.listen.port;
  assert.equal(port(undefined), 8080);
  assert.equal(port(""), 8080);
  assert.equal(port("10000"), 10000);
  for (const bad of ["abc", "0", "70000", "80.5", "-1"]) assert.throws(() => port(bad), /PORT/, bad);
});

test("an Anthropic key alone does not turn on the mock: the OpenAI surface goes to OpenAI", () => {
  const { config, usesMock } = configFromEnv(
    { ANTHROPIC_API_KEY: "sk-ant-test", SLUICE_CLIENT_KEY: "k" },
    "http://127.0.0.1:9999",
  );
  assert.equal(usesMock, false);
  assert.deepEqual(config.upstreams.openai, [
    { name: "openai", baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" },
  ]);
});

test("PORT changes only the port of a config file, never its bind address", () => {
  const fromFile = configFromEnv({ SLUICE_CLIENT_KEY: "k", HOST: "127.0.0.1" }, "http://127.0.0.1:9").config;
  assert.deepEqual(withPort(fromFile, "9001").listen, { host: "127.0.0.1", port: 9001 });
  assert.equal(withPort(fromFile, undefined), fromFile);
  assert.equal(withPort(fromFile, " 9001 ").listen.port, 9001);
  assert.throws(() => withPort(fromFile, "x"), /PORT/);
});
