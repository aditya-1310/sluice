import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { requestBody, runScenario } from "../loadgen/runner.ts";
import { loadScenario } from "../loadgen/scenario.ts";

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    /** Send the same scenario somewhere else, for example through the gateway instead of straight to the mock. */
    url: { type: "string" },
    out: { type: "string" },
    /** Print the request body this scenario sends, then exit. Used to give another tool the same body. */
    "print-body": { type: "boolean", default: false },
    /** Name of an environment variable holding a key to send as "Authorization: Bearer ...". */
    "bearer-env": { type: "string" },
  },
});

if (!values.scenario) {
  console.error(
    "usage: node src/bin/loadgen.ts --scenario <file.json> [--url <target>] [--out <result.json>]",
  );
  process.exit(2);
}

const scenario = loadScenario(values.scenario);
if (values.url) scenario.url = values.url;
if (values["print-body"]) {
  process.stdout.write(requestBody(scenario));
  process.exit(0);
}

console.error(
  `running "${scenario.name}": ${scenario.rate} rps for ${scenario.durationS} s against ${scenario.url}`,
);
const bearer = values["bearer-env"] ? process.env[values["bearer-env"]] : undefined;
if (values["bearer-env"] && !bearer) {
  console.error(`${values["bearer-env"]} is not set`);
  process.exit(2);
}
const result = await runScenario(scenario, bearer ? { authorization: `Bearer ${bearer}` } : {});

const json = `${JSON.stringify(result, null, 2)}\n`;
if (values.out) writeFileSync(values.out, json);
else process.stdout.write(json);

const ms = (us: number) => (us / 1000).toFixed(2);
console.error(
  `done: ${JSON.stringify(result.outcomes)} | ttft p50 ${ms(result.ttftUs.p50Us)} ms, p99 ${ms(result.ttftUs.p99Us)} ms` +
    ` | total p50 ${ms(result.totalUs.p50Us)} ms, p99 ${ms(result.totalUs.p99Us)} ms` +
    ` | sched lag p99 ${ms(result.schedLagUs.p99Us)} ms`,
);
if (result.env.dirty)
  console.error("warning: uncommitted changes in the working tree; do not publish this result");
