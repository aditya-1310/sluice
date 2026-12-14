/** One labelled pair: how similar the cache found the two prompts, and whether they really ask the same thing. */
export interface ScoredPair {
  similarity: number;
  duplicate: boolean;
}

export interface ThresholdRow {
  threshold: number;
  /** Pairs the cache would treat as the same question. */
  hits: number;
  hitRate: number;
  /** Of those, pairs that were really different questions: a wrong answer served from the cache. */
  falseHits: number;
  /** falseHits / hits, or 0 when there are no hits. */
  falseHitRate: number;
  /** Real duplicates the cache would not recognise: a saving missed, not a wrong answer. */
  missedDuplicates: number;
}

/** For each threshold, what a semantic cache using it would have done with these pairs. */
export function evaluateThresholds(
  pairs: readonly ScoredPair[],
  thresholds: readonly number[],
): ThresholdRow[] {
  if (pairs.length === 0) throw new Error("no pairs to evaluate");
  return thresholds.map((threshold) => {
    let hits = 0;
    let falseHits = 0;
    let missedDuplicates = 0;
    for (const { similarity, duplicate } of pairs) {
      if (similarity >= threshold) {
        hits++;
        if (!duplicate) falseHits++;
      } else if (duplicate) {
        missedDuplicates++;
      }
    }
    return {
      threshold,
      hits,
      hitRate: hits / pairs.length,
      falseHits,
      falseHitRate: hits === 0 ? 0 : falseHits / hits,
      missedDuplicates,
    };
  });
}

export function thresholdTable(rows: readonly ThresholdRow[], pairCount: number, duplicates: number): string {
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  return [
    `${pairCount} labelled pairs, ${duplicates} of them real duplicates.`,
    "",
    "| threshold | hits | hit rate | false hits | false-hit rate | duplicates missed |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.threshold.toFixed(3)} | ${r.hits} | ${pct(r.hitRate)} | ${r.falseHits} | ${pct(r.falseHitRate)} | ${r.missedDuplicates} |`,
    ),
  ].join("\n");
}
