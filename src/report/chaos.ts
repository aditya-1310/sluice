import type { Result } from "../loadgen/result.ts";

export interface ChaosRow {
  /** Which gateway settings this run used, for example "retry + fallback". */
  label: string;
  result: Result;
  /** Requests the fake providers received in this run, all providers together. */
  providerRequests: number;
}

const ms = (us: number, count: number) => (count === 0 ? "n/a" : (us / 1000).toFixed(2));

/**
 * The same scenario through the gateway with different resilience settings,
 * against the same misbehaving providers. Shows what the client experienced
 * and what it cost the providers: retries are not free.
 */
export function chaosTable(title: string, rows: readonly ChaosRow[]): string {
  const first = rows[0];
  if (first === undefined) throw new Error("chaos table needs at least one run");
  const scenarioKey = (r: Result) => JSON.stringify(r.scenario);
  if (rows.some((row) => scenarioKey(row.result) !== scenarioKey(first.result))) {
    throw new Error("chaos table needs runs of the same scenario");
  }
  if (rows.some((row) => row.result.env.commit !== first.result.env.commit)) {
    throw new Error("chaos table needs runs of the same commit");
  }

  const lines = rows.map(({ label, result: r, providerRequests }) => {
    const ok = r.outcomes.ok ?? 0;
    const failures =
      Object.entries(r.outcomes)
        .filter(([kind, count]) => kind !== "ok" && (count ?? 0) > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([kind, count]) => `${kind} ${count}`)
        .join(", ") || "none";
    return [
      label,
      `${((ok / Math.max(r.measured, 1)) * 100).toFixed(2)}%`,
      ms(r.totalUs.p50Us, r.totalUs.count),
      ms(r.totalUs.p99Us, r.totalUs.count),
      failures,
      // Includes warm-up requests on both sides, so the ratio is like for like.
      (providerRequests / Math.max(r.scheduled, 1)).toFixed(2),
    ];
  });
  const { name, rate, durationS, warmupS } = first.result.scenario;
  return [
    `${title}: "${name}" at ${rate} rps for ${durationS - warmupS} s per setting.`,
    "",
    "| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |",
    "| --- | --- | --- | --- | --- | --- |",
    ...lines.map((cells) => `| ${cells.join(" | ")} |`),
  ].join("\n");
}
