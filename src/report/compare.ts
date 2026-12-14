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
 * Two-sided p-value of the Mann-Whitney U test, computed exactly: of all the ways the combined runs could
 * be split into two groups of these sizes, the share at least as lopsided as the one observed. It needs no
 * assumption about the shape of the timing distribution, which suits small numbers of runs. Ties are
 * counted as half (rare with timings).
 */
export function mannWhitneyP(a: readonly number[], b: readonly number[]): number {
  const m = a.length;
  const n = b.length;
  let u = 0;
  for (const x of a) for (const y of b) u += x < y ? 1 : x === y ? 0.5 : 0;
  // ways[i][j][k]: orderings of i values from a and j from b in which U equals k.
  const maxU = m * n;
  let previous: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(maxU + 1).fill(0));
  for (let j = 0; j <= n; j++) (previous[j] as number[])[0] = 1;
  for (let i = 1; i <= m; i++) {
    const current: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(maxU + 1).fill(0));
    (current[0] as number[])[0] = 1;
    for (let j = 1; j <= n; j++) {
      for (let k = 0; k <= i * j; k++) {
        // The largest value is either from a (it beats all j values of b, adding j to U) or from b.
        const fromA = k - j >= 0 ? ((previous[j] as number[])[k - j] as number) : 0;
        const fromB = (current[j - 1] as number[])[k] as number;
        (current[j] as number[])[k] = fromA + fromB;
      }
    }
    previous = current;
  }
  const counts = previous[n] as number[];
  const total = counts.reduce((sum, c) => sum + c, 0);
  let atMost = 0;
  let atLeast = 0;
  for (let k = 0; k <= maxU; k++) {
    if (k <= u) atMost += counts[k] as number;
    if (k >= u) atLeast += counts[k] as number;
  }
  return Math.min(1, (2 * Math.min(atMost, atLeast)) / total);
}

export interface Comparison {
  beforeMedian: number;
  afterMedian: number;
  /** afterMedian - beforeMedian. Negative is faster when the samples are times. */
  change: number;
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
 * `minRelative` of the "before" median, so that a real but negligible difference is not reported as a
 * win. The change in medians is shown with a 95% bootstrap interval as a guide to its size; with a
 * handful of runs that interval is somewhat too narrow, which is why it does not decide the verdict.
 */
export function compareSamples(
  before: readonly number[],
  after: readonly number[],
  options: { seed?: number; resamples?: number; minRelative?: number } = {},
): Comparison {
  const { seed = 1, resamples = 10_000, minRelative = 0.02 } = options;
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
  const relativeChange = beforeMedian === 0 ? 0 : change / beforeMedian;
  const p = mannWhitneyP(before, after);
  const real = p < 0.05 && Math.abs(relativeChange) >= minRelative;
  let verdict: Comparison["verdict"] = "no clear difference";
  if (real && change < 0) verdict = "faster";
  if (real && change > 0) verdict = "slower";
  return { beforeMedian, afterMedian, change, relativeChange, low, high, p, verdict };
}
