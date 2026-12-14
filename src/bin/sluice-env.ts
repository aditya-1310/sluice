/**
 * Container / Render entrypoint: configures sluice from environment variables (GROQ_API_KEY,
 * GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, SLUICE_CLIENT_KEY / SLUICE_CLIENT_KEY_SHA256, PORT).
 * When SLUICE_CONFIG is set, loads that JSON file instead (still overriding listen.port if PORT is set).
 */
import { loadConfig } from "../gateway/config.ts";
import { configFromEnv } from "../gateway/env-config.ts";
import { startGateway } from "../gateway/server.ts";
import { validateProfile } from "../mockllm/profile.ts";
import { type MockServer, startMockServer } from "../mockllm/server.ts";

let mock: MockServer | undefined;
let config = process.env.SLUICE_CONFIG ? loadConfig(process.env.SLUICE_CONFIG) : undefined;

if (config !== undefined) {
  if (process.env.PORT) config = { ...config, listen: { host: "0.0.0.0", port: Number(process.env.PORT) } };
} else {
  const probe = configFromEnv(process.env, "http://127.0.0.1:9000");
  if (probe.usesMock) {
    mock = await startMockServer(validateProfile({}), { host: "127.0.0.1", port: 0 });
    console.error(`no live provider key set; started built-in mockllm fallback on ${mock.url}`);
    config = configFromEnv(process.env, mock.url).config;
  } else {
    config = probe.config;
  }
}

const gateway = await startGateway(config);
const upstreams = config.upstreams.openai.map((u) => u.name).join(", ");
console.error(`sluice listening on ${gateway.url} (openai surface -> ${upstreams})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    Promise.all([gateway.close(), mock?.close()]).then(() => process.exit(0));
  });
}
