import { readFileSync } from "node:fs";
import type { Result } from "../loadgen/result.ts";
import { noiseTable, summaryTable } from "../report/report.ts";

const [command, ...files] = process.argv.slice(2);
if ((command !== "summary" && command !== "noise") || files.length === 0) {
  console.error("usage: node src/bin/report.ts <summary|noise> <result.json>...");
  process.exit(2);
}

const results = files.map((file) => JSON.parse(readFileSync(file, "utf8")) as Result);
console.log(command === "noise" ? noiseTable(results) : summaryTable(results));
