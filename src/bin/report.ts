import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../gateway/config.ts";
import type { LedgerEntry } from "../gateway/ledger.ts";
import type { Result } from "../loadgen/result.ts";
import { chaosTable } from "../report/chaos.ts";
import { compareSamples, groupMedians } from "../report/compare.ts";
import { type AutocannonResult, crossCheck } from "../report/crosscheck.ts";
import { overheadSamples, overheadTable } from "../report/overhead.ts";
import { noiseTable, summaryTable } from "../report/report.ts";
import { usageTable } from "../report/usage.ts";

const usage = `usage:
  node src/bin/report.ts summary <result.json>...
  node src/bin/report.ts noise <result.json>...
  node src/bin/report.ts crosscheck <loadgen-result.json> <autocannon.json>
  node src/bin/report.ts overhead <direct-1.json> <gateway-1.json> [<direct-2.json> <gateway-2.json> ...]
  node src/bin/report.ts usage <ledger.jsonl> <gateway-config.json>
  node src/bin/report.ts compare <before-samples.json> <after-samples.json>
  node src/bin/report.ts overhead-samples <out.json> <direct-1.json> <gateway-1.json> [...]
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
if (command === "compare" && files.length === 2) {
  type Samples = {
    node: string;
    commit?: string;
    dirty?: boolean;
    unit: string;
    runsPerProcess?: number;
    cases: Record<string, number[]>;
  };
  const before = readJson(files[0] as string) as Samples;
  const after = readJson(files[1] as string) as Samples;
  if (before.node !== after.node)
    console.error(`warning: different Node versions (${before.node}, ${after.node})`);
  if (before.unit !== after.unit) {
    console.error(`cannot compare ${before.unit} with ${after.unit}`);
    process.exit(2);
  }
  // Rounds inside one process are not independent of each other, so a micro-benchmark file is tested on
  // one median per process. Files without the field already hold one number per run (end-to-end runs).
  if (before.runsPerProcess !== after.runsPerProcess) {
    const count = (n: number | undefined) => (n === undefined ? "an unknown number of" : String(n));
    console.error(
      `the files ran ${count(before.runsPerProcess)} and ${count(after.runsPerProcess)} rounds per process; ` +
        "add runsPerProcess to the older file or rerun it",
    );
    process.exit(2);
  }
  const perProcess = before.runsPerProcess;
  if (perProcess === undefined) {
    console.error("note: no runsPerProcess in these files, so every number is treated as an independent run");
  }
  const units = (runs: number[]) => (perProcess === undefined ? runs : groupMedians(runs, perProcess));
  const rows = Object.keys(before.cases)
    .filter((name) => after.cases[name] !== undefined)
    .map((name) => {
      const b = units(before.cases[name] as number[]);
      const a = units(after.cases[name] as number[]);
      if (b.length < 5 || a.length < 5) {
        return `| ${name} | ${b.length} / ${a.length} | | | | | | too few to test (5 per side needed) |`;
      }
      const c = compareSamples(b, a);
      const pct = (x: number) =>
        Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%` : "n/a";
      const p = c.p < 0.001 ? "<0.001" : c.p.toFixed(3);
      return `| ${name} | ${b.length} / ${a.length} | ${c.beforeMedian.toFixed(2)} | ${c.afterMedian.toFixed(2)} | ${pct(c.relativeChange)} | ${c.low.toFixed(2)} to ${c.high.toFixed(2)} | ${p} | ${c.verdict} |`;
    });
  if (rows.length === 0) {
    console.error("no matching case names between the two sample files");
    process.exit(2);
  }
  const short = (commit: string | undefined) => (commit ?? "unknown").slice(0, 10);
  const nodeLabel =
    before.node === after.node ? `Node ${after.node}` : `Node ${before.node} -> ${after.node}`;
  console.log(
    [
      `Before ${short(before.commit)}, after ${short(after.commit)}, ${nodeLabel}. Medians in ${before.unit}.`,
      ...(before.dirty || after.dirty ? ["WARNING: at least one side had uncommitted code changes."] : []),
      ...(perProcess === undefined
        ? []
        : [
            `Each process ran ${perProcess} rounds; the test uses each process's median, so "runs" counts processes.`,
          ]),
      "A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;",
      "the 95% bootstrap interval is a guide to its size.",
      "",
      "| case | runs | before | after | change | interval | p | verdict |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
    ].join("\n"),
  );
  process.exit(0);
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
if (command === "overhead-samples" && files.length >= 3 && files.length % 2 === 1) {
  // The added latency of each pair, saved in the format `compare` reads.
  const [out, ...pairs] = files as [string, ...string[]];
  const runs = pairs.map((file) => readJson(file) as Result);
  const cases = overheadSamples(
    runs.filter((_, i) => i % 2 === 0),
    runs.filter((_, i) => i % 2 === 1),
  );
  const first = runs[0] as Result;
  const dirty = runs.some((r) => r.env.dirty);
  const file = { node: first.env.nodeVersion, commit: first.env.commit, dirty, unit: "ms added", cases };
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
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
