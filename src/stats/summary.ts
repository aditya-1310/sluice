/** Latency statistics for one set of samples. All values are microseconds. */
export interface Summary {
  count: number;
  minUs: number;
  meanUs: number;
  p50Us: number;
  p90Us: number;
  p95Us: number;
  p99Us: number;
  p999Us: number;
  maxUs: number;
}

/**
 * Nearest-rank percentile of an ascending list: the smallest sample that has
 * at least p% of all samples at or below it. It always returns a value that
 * was actually measured, never an interpolated one.
 */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) throw new RangeError("percentile of no samples");
  if (!(p > 0 && p <= 100)) throw new RangeError(`percentile must be in (0, 100], got ${p}`);
  const rank = Math.ceil((p * sorted.length) / 100);
  return sorted[Math.max(rank, 1) - 1] as number;
}

/**
 * Every sample is kept and sorted, so the percentiles are exact. At 8 bytes
 * a sample this stays small for the run sizes used here (a million samples
 * is 8 MB), which is why no approximating histogram is used.
 */
export function summarize(samplesUs: ArrayLike<number>): Summary {
  const count = samplesUs.length;
  if (count === 0) {
    return { count: 0, minUs: 0, meanUs: 0, p50Us: 0, p90Us: 0, p95Us: 0, p99Us: 0, p999Us: 0, maxUs: 0 };
  }
  const sorted = Float64Array.from(samplesUs).sort();
  let sum = 0;
  for (const value of sorted) sum += value;
  return {
    count,
    minUs: sorted[0] as number,
    meanUs: sum / count,
    p50Us: percentile(sorted, 50),
    p90Us: percentile(sorted, 90),
    p95Us: percentile(sorted, 95),
    p99Us: percentile(sorted, 99),
    p999Us: percentile(sorted, 99.9),
    maxUs: sorted[count - 1] as number,
  };
}
