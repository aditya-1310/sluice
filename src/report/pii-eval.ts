import { findPii, type PiiKind } from "../gateway/pii.ts";

/** A text and the personal data a careful person marked in it. */
export interface PiiSample {
  text: string;
  entities: { kind: PiiKind; value: string }[];
}

export interface PiiScore {
  kind: PiiKind;
  /** How many the samples contain. */
  expected: number;
  /** How many the detectors reported. */
  found: number;
  /** Reported and really there. */
  correct: number;
  /** correct / found: how often a masked span really was personal data (1 when nothing was found). */
  precision: number;
  /** correct / expected: how much of the personal data was masked (1 when there was none). */
  recall: number;
}

/** Precision and recall of the detectors, per kind, against hand-labelled samples. */
export function evaluatePii(samples: readonly PiiSample[], kinds: readonly PiiKind[]): PiiScore[] {
  const totals = new Map(kinds.map((kind) => [kind, { expected: 0, found: 0, correct: 0 }]));
  for (const { text, entities } of samples) {
    const found = findPii(text, kinds);
    for (const kind of kinds) {
      const t = totals.get(kind) as { expected: number; found: number; correct: number };
      const expected = entities.filter((e) => e.kind === kind).map((e) => e.value);
      const reported = found.filter((f) => f.kind === kind).map((f) => f.value);
      t.expected += expected.length;
      t.found += reported.length;
      // Each expected value can be matched once, so duplicates are counted fairly.
      const unmatched = [...expected];
      for (const value of reported) {
        const at = unmatched.indexOf(value);
        if (at >= 0) {
          unmatched.splice(at, 1);
          t.correct++;
        }
      }
    }
  }
  return kinds.map((kind) => {
    const { expected, found, correct } = totals.get(kind) as {
      expected: number;
      found: number;
      correct: number;
    };
    return {
      kind,
      expected,
      found,
      correct,
      precision: found === 0 ? 1 : correct / found,
      recall: expected === 0 ? 1 : correct / expected,
    };
  });
}

export function piiTable(scores: readonly PiiScore[], sampleCount: number): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  return [
    `${sampleCount} labelled samples.`,
    "",
    "| kind | in samples | reported | correct | precision | recall |",
    "| --- | --- | --- | --- | --- | --- |",
    ...scores.map(
      (s) =>
        `| ${s.kind} | ${s.expected} | ${s.found} | ${s.correct} | ${pct(s.precision)} | ${pct(s.recall)} |`,
    ),
  ].join("\n");
}
