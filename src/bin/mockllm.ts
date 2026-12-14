import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { validateProfile } from "../mockllm/profile.ts";
import { startMockServer } from "../mockllm/server.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "9000" },
    host: { type: "string", default: "127.0.0.1" },
    profile: { type: "string" },
  },
});

const profile = validateProfile(values.profile ? JSON.parse(readFileSync(values.profile, "utf8")) : {});
const mock = await startMockServer(profile, { port: Number(values.port), host: values.host });
console.log(`mockllm listening on ${mock.url}`);
console.log(JSON.stringify(profile));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const totals = mock.ledger.totals();
    console.log(`mockllm stopping after ${totals.requests} requests`);
    mock.close().then(() => process.exit(0));
  });
}
