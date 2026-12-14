import { mulberry32 } from "../stats/rng.ts";

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("median of no samples");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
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
  verdict: "faster" | "slower" | "no clear difference";
}

/**
 * Compares two sets of repeated measurements of a time (lower is better). The change in medians is
 * reported with a 95% bootstrap interval: both sets are resampled with replacement many times and the
 * spread of the resulting changes is taken as the uncertainty. A change is only claimed when the whole
 * interval is on one side of zero and the change is at least `minRelative` of the "before" median, so that
 * a difference too small to matter is not reported as a win.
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
  const bigEnough = Math.abs(relativeChange) >= minRelative;
  let verdict: Comparison["verdict"] = "no clear difference";
  if (bigEnough && high < 0) verdict = "faster";
  if (bigEnough && low > 0) verdict = "slower";
  return { beforeMedian, afterMedian, change, relativeChange, low, high, verdict };
}
