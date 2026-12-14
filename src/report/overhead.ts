import type { Result } from "../loadgen/result.ts";
import { spread } from "./report.ts";

const ms = (us: number) => (us / 1000).toFixed(2);

const METRICS: [string, (r: Result) => number][] = [
  ["ttft p50", (r) => r.ttftUs.p50Us],
  ["ttft p99", (r) => r.ttftUs.p99Us],
  ["total p50", (r) => r.totalUs.p50Us],
  ["total p99", (r) => r.totalUs.p99Us],
];

/**
 * The added milliseconds of every pair, per metric, in the order the pairs ran: the input to a
 * before/after comparison of two gateway versions (`report.ts compare`). The pairs are checked
 * exactly as for the overhead table.
 */
export function overheadSamples(
  direct: readonly Result[],
  viaGateway: readonly Result[],
): Record<string, number[]> {
  overheadTable(direct, viaGateway);
  return Object.fromEntries(
    METRICS.map(([label, pick]) => [
      `${label} added`,
      direct.map((d, i) => (pick(viaGateway[i] as Result) - pick(d)) / 1000),
    ]),
  );
}

/**
 * What the gateway adds, from paired runs: each pair is the same scenario sent
 * once straight to the provider and once through the gateway. The fake
 * provider gives both runs identical replies, so the difference within a pair
 * is the gateway. Several pairs show how steady that difference is.
 */
export function overheadTable(direct: readonly Result[], viaGateway: readonly Result[]): string {
  const first = direct[0];
  if (first === undefined || viaGateway.length === 0)
    throw new Error("overhead needs at least one pair of runs");
  if (direct.length !== viaGateway.length) {
    throw new Error("overhead needs the same number of direct and gateway runs");
  }
  const all = [...direct, ...viaGateway];
  const scenarioKey = (r: Result) => JSON.stringify({ ...r.scenario, url: "" });
  if (all.some((r) => scenarioKey(r) !== scenarioKey(first))) {
    throw new Error("overhead needs runs of the same scenario, differing only in the target URL");
  }
  if (all.some((r) => r.env.commit !== first.env.commit)) {
    throw new Error("overhead needs runs of the same commit");
  }
  if (direct.some((d, i) => d.scenario.url === (viaGateway[i] as Result).scenario.url)) {
    throw new Error("each pair must be two different targets: the provider directly, then the gateway");
  }
  if (all.some((r) => r.measured !== first.measured)) {
    throw new Error("overhead needs runs that measured the same number of requests");
  }
  const failed = all.reduce((sum, r) => sum + r.measured - (r.outcomes.ok ?? 0), 0);
  if (failed > 0 || all.some((r) => r.totalUs.count === 0 || r.ttftUs.count === 0)) {
    // A failed request leaves no latency sample, so a gateway that failed its slow requests would look faster.
    throw new Error(`overhead needs runs with no failed requests (${failed} failed)`);
  }

  const metrics: [string, (r: Result) => number][] = METRICS;
  const rows = metrics.map(([label, pick]) => {
    const added = spread(direct.map((d, i) => pick(viaGateway[i] as Result) - pick(d)));
    return `| ${label} | ${ms(spread(direct.map(pick)).median)} | ${ms(spread(viaGateway.map(pick)).median)} | ${ms(added.median)} | ${ms(added.min)} | ${ms(added.max)} |`;
  });
  const { name, rate, durationS, warmupS } = first.scenario;
  return [
    `Gateway overhead on "${name}": ${direct.length} pairs, ${rate} rps for ${durationS - warmupS} s per run, ${first.measured} requests per run.`,
    ...(all.some((r) => r.env.dirty) ? ["", "WARNING: at least one run had uncommitted code changes."] : []),
    "",
    "| metric | direct ms | via gateway ms | added ms (median) | added min | added max |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}
