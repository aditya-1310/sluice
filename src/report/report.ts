import type { Result } from "../loadgen/result.ts";
import type { Summary } from "../stats/summary.ts";

/** Run-to-run variation of one number across repeated runs of the same scenario. */
export interface Spread {
  median: number;
  min: number;
  max: number;
  /** (max - min) / median, as a percentage. */
  spreadPct: number;
}

export function spread(values: readonly number[]): Spread {
  if (values.length === 0) throw new RangeError("spread of no values");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  const min = sorted[0] as number;
  const max = sorted.at(-1) as number;
  return { median, min, max, spreadPct: median === 0 ? 0 : ((max - min) / median) * 100 };
}

const ms = (us: number) => (us / 1000).toFixed(2);
/** A summary of no samples holds zeros. Those are not measurements and must not be printed as such. */
const msOf = (summary: Summary, pick: (s: Summary) => number) =>
  summary.count === 0 ? "n/a" : ms(pick(summary));

function markdownTable(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/** One row per result file. */
export function summaryTable(results: readonly Result[]): string {
  const rows = results.map((r) => {
    const failed = r.measured - (r.outcomes.ok ?? 0);
    return [
      r.scenario.name,
      String(r.scenario.rate),
      r.achievedRps.toFixed(1),
      `${((failed / Math.max(r.measured, 1)) * 100).toFixed(2)}%`,
      msOf(r.ttftUs, (x) => x.p50Us),
      msOf(r.ttftUs, (x) => x.p99Us),
      msOf(r.totalUs, (x) => x.p50Us),
      msOf(r.totalUs, (x) => x.p99Us),
      msOf(r.schedLagUs, (x) => x.p99Us),
    ];
  });
  return markdownTable(
    [
      "scenario",
      "target rps",
      "ok rps",
      "failed",
      "ttft p50 ms",
      "ttft p99 ms",
      "total p50 ms",
      "total p99 ms",
      "lag p99 ms",
    ],
    rows,
  );
}

/**
 * The noise floor: how much each metric moves between identical runs.
 * A later claim such as "the gateway adds 0.4 ms" only means something
 * if 0.4 ms is clearly larger than the spread shown here.
 */
export function noiseTable(results: readonly Result[]): string {
  const first = results[0];
  if (first === undefined) throw new RangeError("noise table needs at least one run");
  const scenarioKey = JSON.stringify(first.scenario);
  if (results.some((r) => JSON.stringify(r.scenario) !== scenarioKey)) {
    throw new Error("noise table needs runs of the same scenario");
  }
  if (results.some((r) => r.env.commit !== first.env.commit)) {
    throw new Error("noise table needs runs of the same commit");
  }
  if (results.some((r) => r.totalUs.count === 0)) {
    throw new Error("noise table needs runs with successful requests; one run has no successful requests");
  }

  const metrics: [string, (r: Result) => number][] = [
    ["ttft p50", (r) => r.ttftUs.p50Us],
    ["ttft p99", (r) => r.ttftUs.p99Us],
    ["total p50", (r) => r.totalUs.p50Us],
    ["total p99", (r) => r.totalUs.p99Us],
    ["sched lag p99", (r) => r.schedLagUs.p99Us],
  ];
  const rows = metrics.map(([label, pick]) => {
    const s = spread(results.map(pick));
    return [label, ms(s.median), ms(s.min), ms(s.max), `${s.spreadPct.toFixed(1)}%`];
  });
  const failed = results.reduce((sum, r) => sum + r.measured - (r.outcomes.ok ?? 0), 0);
  const { name, rate, durationS, warmupS } = first.scenario;
  return [
    `Noise floor for "${name}": ${results.length} runs, ${rate} rps for ${durationS - warmupS} s each, ${failed} failed requests in total.`,
    ...(results.some((r) => r.env.dirty)
      ? ["", "WARNING: at least one run had uncommitted code changes."]
      : []),
    "",
    markdownTable(["metric", "median ms", "min ms", "max ms", "spread"], rows),
  ].join("\n");
}
