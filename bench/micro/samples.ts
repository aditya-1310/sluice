/**
 * Shared by the micro-benchmarks: `--out file.json` saves every run's number in the order it was run,
 * with the Node version and the commit, for `node src/bin/report.ts compare`. With `--append`, the runs
 * are added to an existing file, so before and after can be measured in alternating separate processes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { captureEnv } from "../../src/envinfo/capture.ts";

export interface SampleFile {
  node: string;
  commit: string;
  dirty?: boolean;
  unit: string;
  /** Rounds each process ran per case; `report compare` tests one median per process. */
  runsPerProcess?: number;
  cases: Record<string, number[]>;
}

export function sampleOutput(unit: string) {
  const at = process.argv.indexOf("--out");
  const path = at >= 0 ? process.argv[at + 1] : undefined;
  if (at >= 0 && (path === undefined || path.startsWith("--"))) {
    console.error("--out needs a file name");
    process.exit(2);
  }
  // Checked before measuring, so a typo does not throw away minutes of runs.
  if (path !== undefined && !existsSync(dirname(resolve(path)))) {
    console.error(`the folder for ${path} does not exist`);
    process.exit(2);
  }
  const append = process.argv.includes("--append");
  const cases: Record<string, number[]> = {};

  return {
    /** Records one case's runs, in the order they were run. */
    record(name: string, runs: readonly number[]) {
      cases[name] = [...runs];
    },
    save() {
      if (path === undefined || Object.keys(cases).length === 0) return;
      const counts = new Set(Object.values(cases).map((runs) => runs.length));
      if (counts.size !== 1) throw new Error("every case must run the same number of rounds");
      const runsPerProcess = [...counts][0] as number;
      const env = captureEnv();
      let file: SampleFile = {
        node: process.version,
        commit: env.commit,
        dirty: env.dirty,
        unit,
        runsPerProcess,
        cases: {},
      };
      if (append && existsSync(path)) {
        const previous = JSON.parse(readFileSync(path, "utf8")) as SampleFile;
        if (
          previous.node !== file.node ||
          previous.commit !== file.commit ||
          Boolean(previous.dirty) !== env.dirty ||
          previous.unit !== unit ||
          previous.runsPerProcess !== runsPerProcess
        ) {
          console.error(
            `${path} holds runs of another Node version, commit, dirty state, unit or round count; not appending`,
          );
          process.exit(2);
        }
        file = previous;
      }
      for (const [name, runs] of Object.entries(cases))
        file.cases[name] = [...(file.cases[name] ?? []), ...runs];
      writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
    },
  };
}
