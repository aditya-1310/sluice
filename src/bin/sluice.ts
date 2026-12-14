import { parseArgs } from "node:util";
import { loadConfig } from "../gateway/config.ts";
import { startGateway } from "../gateway/server.ts";

const { values } = parseArgs({ options: { config: { type: "string" } } });
if (!values.config) {
  console.error("usage: node src/bin/sluice.ts --config <config.json>");
  process.exit(2);
}

const config = loadConfig(values.config);
// Standard output carries the access log, so everything else goes to standard error.
for (const target of [...config.upstreams.openai, ...config.upstreams.anthropic]) {
  if (target.apiKeyEnv !== null && !process.env[target.apiKeyEnv]) {
    console.error(
      `warning: ${target.apiKeyEnv} is not set; requests to ${target.name} will carry no provider key`,
    );
  }
}
if (config.keys.length === 0)
  console.error("warning: no client keys configured; every request will get a 401");

const gateway = await startGateway(config);
console.error(`sluice listening on ${gateway.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    gateway.close().then(() => process.exit(0));
  });
}
