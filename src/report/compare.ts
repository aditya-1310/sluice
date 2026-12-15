import { mulberry32 } from "../stats/rng.ts";

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("median of no samples");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * Splits runs saved in order, `perProcess` at a time, and returns each process's median. Rounds inside
 * one process share its JIT, heap and CPU state, so the test must count processes, not rounds.
 */
export function groupMedians(runs: readonly number[], perProcess: number): number[] {
  if (!Number.isInteger(perProcess) || perProcess < 1) throw new RangeError("runs per process must be >= 1");
  if (runs.length % perProcess !== 0) {
    throw new RangeError(`${runs.length} runs is not a whole number of processes of ${perProcess}`);
  }
  const medians: number[] = [];
  for (let i = 0; i < runs.length; i += perProcess) medians.push(median(runs.slice(i, i + perProcess)));
  return medians;
}

function binomRow(c: number): number[] {
  const row = new Array<number>(c + 1).fill(0);
  row[0] = 1;
  for (let r = 1; r <= c; r++) {
    for (let k = r; k >= 1; k--) row[k] = (row[k] as number) + (row[k - 1] as number);
  }
  return row;
}

/**
 * Two-sided p-value of the Mann-Whitney U test, computed as the exact permutation share across all
 * C(m + n, m) splits of the combined runs into groups of size m and n, ties included. Equal values are
 * processed together as a block so tied splits are counted with their exact multiplicity.
 */
export function mannWhitneyP(a: readonly number[], b: readonly number[]): number {
  const m = a.length;
  const n = b.length;
  let twoU = 0;
  for (const x of a) for (const y of b) twoU += x < y ? 2 : x === y ? 1 : 0;

  const combined = [...a, ...b].sort((x, y) => x - y);
  const groups: number[] = [];
  for (let idx = 0; idx < combined.length; ) {
    let end = idx + 1;
    while (end < combined.length && combined[end] === combined[idx]) end++;
    groups.push(end - idx);
    idx = end;
  }

  // ways[i][k]: splits of the elements seen so far with i assigned to `a` and 2*U equal to k.
  const maxTwoU = 2 * m * n;
  let ways = Array.from({ length: m + 1 }, () => new Float64Array(maxTwoU + 1));
  (ways[0] as Float64Array)[0] = 1;
  let placed = 0;
  for (const c of groups) {
    const choose = binomRow(c);
    const next = Array.from({ length: m + 1 }, () => new Float64Array(maxTwoU + 1));
    const iMax = Math.min(m, placed);
    for (let i = 0; i <= iMax; i++) {
      const bPlaced = placed - i;
      if (bPlaced > n) continue;
      const src = ways[i] as Float64Array;
      const maxK = 2 * i * bPlaced;
      const aMax = Math.min(c, m - i);
      for (let aPick = 0; aPick <= aMax; aPick++) {
        const bPick = c - aPick;
        if (bPlaced + bPick > n) continue;
        const mult = choose[aPick] as number;
        const delta = 2 * i * bPick + aPick * bPick;
        const dst = next[i + aPick] as Float64Array;
        for (let k = 0; k <= maxK; k++) {
          const w = src[k] as number;
          if (w !== 0) dst[k + delta] = (dst[k + delta] as number) + w * mult;
        }
      }
    }
    ways = next;
    placed += c;
  }

  const counts = ways[m] as Float64Array;
  let total = 0;
  let atMost = 0;
  let atLeast = 0;
  for (let k = 0; k <= maxTwoU; k++) {
    const w = counts[k] as number;
    total += w;
    if (k <= twoU) atMost += w;
    if (k >= twoU) atLeast += w;
  }
  return Math.min(1, (2 * Math.min(atMost, atLeast)) / total);
}

export interface Comparison {
  beforeMedian: number;
  afterMedian: number;
  /** afterMedian - beforeMedian. Negative is faster when the samples are times. */
  change: number;
  /** change / |beforeMedian|, or +/-Infinity when beforeMedian is 0 and change is non-zero. */
  relativeChange: number;
  /** 95% bootstrap interval for the change in medians. */
  low: number;
  high: number;
  /** Two-sided Mann-Whitney p-value: how likely a difference this lopsided is from noise alone. */
  p: number;
  verdict: "faster" | "slower" | "no clear difference";
}

/**
 * Compares two sets of repeated measurements of a time (lower is better). The verdict needs both a
 * difference unlikely to be noise (exact Mann-Whitney test, p below 0.05) and a change of at least
 * `minRelative` of |beforeMedian| (and `minAbsolute` when given), so that a real but negligible
 * difference is not reported as a win. The change in medians is shown with a 95% bootstrap interval
 * as a guide to its size; with a handful of runs that interval is somewhat too narrow, which is why
 * it does not decide the verdict.
 */
export function compareSamples(
  before: readonly number[],
  after: readonly number[],
  options: { seed?: number; resamples?: number; minRelative?: number; minAbsolute?: number } = {},
): Comparison {
  const { seed = 1, resamples = 10_000, minRelative = 0.02, minAbsolute = 0 } = options;
  if (before.length < 5 || after.length < 5)
    throw new RangeError("comparison needs at least 5 runs on each side");
  const next = mulberry32(seed);
  const resample = (values: readonly number[]) =>
    median(Array.from({ length: values.length }, () => values[Math.floor(next() * values.length)] as number));
  const changes = Array.from({ length: resamples }, () => resample(after) - resample(before)).sort(
    (a, b) => a - b,
  );
  const low = changes[Math.floor(resamples * 0.025)] as number;
  const high = changes[Math.ceil(resamples * 0.975) - 1] as number;

  const beforeMedian = median(before);
  const afterMedian = median(after);
  const change = afterMedian - beforeMedian;
  const relativeChange =
    beforeMedian === 0
      ? change === 0
        ? 0
        : change > 0
          ? Number.POSITIVE_INFINITY
          : Number.NEGATIVE_INFINITY
      : change / Math.abs(beforeMedian);
  const p = mannWhitneyP(before, after);
  const bigEnough =
    Math.abs(change) >= minAbsolute &&
    (beforeMedian === 0 ? change !== 0 : Math.abs(relativeChange) >= minRelative);
  const real = p < 0.05 && bigEnough;
  let verdict: Comparison["verdict"] = "no clear difference";
  if (real && change < 0) verdict = "faster";
  if (real && change > 0) verdict = "slower";
  return { beforeMedian, afterMedian, change, relativeChange, low, high, p, verdict };
}
