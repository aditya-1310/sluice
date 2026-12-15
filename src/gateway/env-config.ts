import { hashKey } from "./auth.ts";
import { type GatewayConfig, validateConfig } from "./config.ts";

/**
 * Builds a validated GatewayConfig from environment variables, for container hosts such as Render.
 *
 * OpenAI-compatible upstreams are added in failover order from whichever provider keys are present
 * (GROQ_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY). When none is set yet, `mockBaseUrl` is used so the
 * service boots and serves health checks and demo traffic until a live provider key is configured.
 */
export function configFromEnv(
  env: Record<string, string | undefined>,
  mockBaseUrl: string,
): { config: GatewayConfig; usesMock: boolean } {
  const sha256 =
    env.SLUICE_CLIENT_KEY_SHA256?.trim() ||
    (env.SLUICE_CLIENT_KEY?.trim() ? hashKey(env.SLUICE_CLIENT_KEY.trim()) : undefined);
  if (!sha256) {
    throw new Error("set SLUICE_CLIENT_KEY or SLUICE_CLIENT_KEY_SHA256 so the gateway is not open");
  }

  const openaiUpstreams: { name: string; baseUrl: string; apiKeyEnv: string | null }[] = [];
  if (env.GROQ_API_KEY?.trim()) {
    openaiUpstreams.push({
      name: "groq",
      baseUrl: env.GROQ_BASE_URL?.trim() || "https://api.groq.com/openai",
      apiKeyEnv: "GROQ_API_KEY",
    });
  }
  if (env.GEMINI_API_KEY?.trim()) {
    openaiUpstreams.push({
      name: "gemini",
      baseUrl: env.GEMINI_BASE_URL?.trim() || "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyEnv: "GEMINI_API_KEY",
    });
  }
  if (env.OPENAI_API_KEY?.trim()) {
    openaiUpstreams.push({
      name: "openai",
      baseUrl: env.OPENAI_BASE_URL?.trim() || "https://api.openai.com",
      apiKeyEnv: "OPENAI_API_KEY",
    });
  }
  // An Anthropic-only deployment still needs some OpenAI-surface upstream; the real one answers honestly
  // (it rejects calls without a key), where a mock would hand out made-up replies.
  if (openaiUpstreams.length === 0 && env.ANTHROPIC_API_KEY?.trim()) {
    openaiUpstreams.push({ name: "openai", baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" });
  }
  const usesMock = openaiUpstreams.length === 0;
  if (usesMock) {
    openaiUpstreams.push({ name: "mock", baseUrl: mockBaseUrl, apiKeyEnv: null });
  }

  const maskRaw = env.SLUICE_PII_MASK ?? "email,phone,card,ssn";
  const mask = maskRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  const config = validateConfig({
    listen: {
      host: env.HOST?.trim() || "0.0.0.0",
      port: parsePort(env.PORT) ?? 8080,
    },
    upstreams: {
      openai: openaiUpstreams,
      anthropic: {
        name: "anthropic",
        baseUrl: env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com",
        apiKeyEnv: "ANTHROPIC_API_KEY",
      },
    },
    keys: [
      {
        id: env.SLUICE_CLIENT_KEY_ID?.trim() || "default",
        sha256,
        rpm: env.SLUICE_KEY_RPM === "null" ? null : Number(env.SLUICE_KEY_RPM ?? "60"),
        tpm: env.SLUICE_KEY_TPM === "null" ? null : Number(env.SLUICE_KEY_TPM ?? "100000"),
      },
    ],
    ledgerPath:
      env.SLUICE_LEDGER_PATH === "null" ? null : (env.SLUICE_LEDGER_PATH ?? "/tmp/sluice-usage.jsonl"),
    cache: {
      exact: env.SLUICE_EXACT_CACHE !== "false",
      ttlMs: Number(env.SLUICE_CACHE_TTL_MS ?? "3600000"),
    },
    pii: { mask },
    accessLog: env.SLUICE_ACCESS_LOG !== "false",
  });

  return { config, usesMock };
}

/** Reads PORT: unset or empty means no override; anything else must be a whole number from 1 to 65535. */
function parsePort(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const port = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!(port >= 1 && port <= 65_535)) throw new Error(`PORT must be a number from 1 to 65535, got "${text}"`);
  return port;
}

/** Applies a PORT override to a config loaded from a file, keeping the file's bind address. */
export function withPort(config: GatewayConfig, value: string | undefined): GatewayConfig {
  const port = parsePort(value);
  return port === undefined ? config : { ...config, listen: { ...config.listen, port } };
}
