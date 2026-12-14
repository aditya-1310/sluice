import { readFileSync } from "node:fs";
import { loadConfig } from "../gateway/config.ts";
import type { LedgerEntry } from "../gateway/ledger.ts";
import type { Result } from "../loadgen/result.ts";
import { chaosTable } from "../report/chaos.ts";
import { type AutocannonResult, crossCheck } from "../report/crosscheck.ts";
import { overheadTable } from "../report/overhead.ts";
import { noiseTable, summaryTable } from "../report/report.ts";
import { usageTable } from "../report/usage.ts";

const usage = `usage:
  node src/bin/report.ts summary <result.json>...
  node src/bin/report.ts noise <result.json>...
  node src/bin/report.ts crosscheck <loadgen-result.json> <autocannon.json>
  node src/bin/report.ts overhead <direct-1.json> <gateway-1.json> [<direct-2.json> <gateway-2.json> ...]
  node src/bin/report.ts usage <ledger.jsonl> <gateway-config.json>
  node src/bin/report.ts chaos <title> <label> <result.json> <provider-requests> [<label> <result.json> <provider-requests> ...]`;

const [command, ...files] = process.argv.slice(2);
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

if (command === "crosscheck" && files.length === 2) {
  // Exit codes: 0 the tools agree, 1 they disagree, 2 the runs could not be compared at all.
  try {
    const check = crossCheck(
      readJson(files[0] as string) as Result,
      readJson(files[1] as string) as AutocannonResult,
    );
    console.log(check.table);
    process.exit(check.pass ? 0 : 1);
  } catch (error) {
    console.error(`cross-check not possible: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
if (command === "usage" && files.length === 2) {
  // A crash can leave the last line half written; such a line is skipped and counted, not fatal.
  const entries: LedgerEntry[] = [];
  let unreadable = 0;
  for (const line of readFileSync(files[0] as string, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line) as LedgerEntry);
    } catch {
      unreadable++;
    }
  }
  if (unreadable > 0) console.error(`skipped ${unreadable} unreadable ledger line(s)`);
  console.log(usageTable(entries, loadConfig(files[1] as string).prices));
  process.exit(0);
}
if (command === "chaos" && files.length >= 4 && (files.length - 1) % 3 === 0) {
  const [title, ...triples] = files as [string, ...string[]];
  const rows = [];
  for (let i = 0; i < triples.length; i += 3) {
    rows.push({
      label: triples[i] as string,
      result: readJson(triples[i + 1] as string) as Result,
      providerRequests: Number(triples[i + 2]),
    });
  }
  console.log(chaosTable(title, rows));
  process.exit(0);
}
if (command === "overhead" && files.length >= 2 && files.length % 2 === 0) {
  // Files alternate: the direct run of a pair, then its gateway run.
  const runs = files.map((file) => readJson(file) as Result);
  console.log(
    overheadTable(
      runs.filter((_, i) => i % 2 === 0),
      runs.filter((_, i) => i % 2 === 1),
    ),
  );
  process.exit(0);
}
if ((command !== "summary" && command !== "noise") || files.length === 0) {
  console.error(usage);
  process.exit(2);
}

const results = files.map((file) => readJson(file) as Result);
console.log(command === "noise" ? noiseTable(results) : summaryTable(results));
