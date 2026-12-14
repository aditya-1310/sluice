import type { Result } from "../loadgen/result.ts";

/** The parts of autocannon's `--json` output that are read here. Its latencies are whole milliseconds. */
export interface AutocannonResult {
  latency: { p50: number; p90: number; p99: number; totalCount: number };
  requests: { total: number };
  "2xx": number;
  non2xx: number;
  errors: number;
  timeouts: number;
}

/** How far apart the two tools may be and still count as agreeing. */
export interface Tolerance {
  p50Ms: number;
  p90Ms: number;
}

/** autocannon rounds to whole milliseconds, so anything under about 1 ms cannot be told apart. */
export const defaultTolerance: Tolerance = { p50Ms: 2, p90Ms: 5 };

/** Below this many requests per tool a percentile is too few requests to mean anything. */
const MIN_SAMPLES = 30;

/**
 * Compares this project's load generator with autocannon, an established tool,
 * on the same target. If two independently written tools report the same
 * latency, a bug in how ours measures time is unlikely.
 *
 * The comparison is only fair when both send one request at a time, and only
 * for whole, non-streaming replies: autocannon has no notion of a first token.
 * See docs/adr/0002-cross-check-method.md for why they are not compared under load.
 */
export function crossCheck(
  ours: Result,
  theirs: AutocannonResult,
  tolerance: Tolerance = defaultTolerance,
): { pass: boolean; table: string } {
  if (ours.scenario.stream) throw new Error("cross-check needs a non-streaming scenario");
  const ourFailures = ours.measured - (ours.outcomes.ok ?? 0);
  const theirFailures = theirs.non2xx + theirs.errors + theirs.timeouts;
  if (ourFailures > 0 || theirFailures > 0) {
    throw new Error(
      `cross-check needs runs with no failed requests (loadgen ${ourFailures}, autocannon ${theirFailures})`,
    );
  }
  if (ours.measured < MIN_SAMPLES || theirs.requests.total < MIN_SAMPLES) {
    throw new Error(
      `cross-check needs at least ${MIN_SAMPLES} requests from each tool (loadgen ${ours.measured}, autocannon ${theirs.requests.total})`,
    );
  }
  // When a rate is set, autocannon "corrects" for coordinated omission by adding
  // made-up samples to its histogram. Those are not measurements of single requests.
  if (theirs.latency.totalCount > theirs.requests.total) {
    throw new Error(
      `autocannon reported ${theirs.latency.totalCount} latency samples for ${theirs.requests.total} requests: ` +
        "the extra ones are synthetic. Run it with -C (--ignoreCoordinatedOmission).",
    );
  }

  let pass = true;
  const row = (label: string, ourUs: number, theirMs: number, allowedMs?: number) => {
    const ourMs = ourUs / 1000;
    let verdict = "not judged";
    if (allowedMs !== undefined) {
      const agree = Math.abs(ourMs - theirMs) <= allowedMs;
      if (!agree) pass = false;
      verdict = agree ? "agree" : "DISAGREE";
    }
    return `| ${label} | ${ourMs.toFixed(2)} | ${theirMs} | ${(ourMs - theirMs).toFixed(2)} | ${allowedMs ?? "-"} | ${verdict} |`;
  };
  const table = [
    `Cross-check on "${ours.scenario.name}": loadgen measured ${ours.measured} requests at ${ours.scenario.rate} rps, ` +
      `autocannon ${theirs.requests.total} one after another.`,
    "",
    "| metric | loadgen ms | autocannon ms | difference ms | allowed ms | verdict |",
    "| --- | --- | --- | --- | --- | --- |",
    row("total p50", ours.totalUs.p50Us, theirs.latency.p50, tolerance.p50Ms),
    row("total p90", ours.totalUs.p90Us, theirs.latency.p90, tolerance.p90Ms),
    // With a few hundred samples p99 is the third or fourth slowest request: shown, not judged.
    row("total p99", ours.totalUs.p99Us, theirs.latency.p99),
  ].join("\n");
  return { pass, table };
}
