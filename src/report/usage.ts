import type { ModelPrice } from "../gateway/config.ts";
import type { LedgerEntry } from "../gateway/ledger.ts";

/**
 * Prices are dollars per million tokens. Each is turned into whole nano-dollars per million tokens, so
 * tokens x price is an exact integer (in units of 1e-15 dollars) and sums of any size carry no rounding.
 */
const nano = (dollarsPerMillion: number) => BigInt(Math.round(dollarsPerMillion * 1e9));
const FEMTO_PER_MICRO = 1_000_000_000n;

/** Exact total in 1e-15 dollars, shown as dollars to the micro-dollar, rounded half up. */
function dollars(femto: bigint): string {
  const micro = (femto + FEMTO_PER_MICRO / 2n) / FEMTO_PER_MICRO;
  return `${micro / 1_000_000n}.${String(micro % 1_000_000n).padStart(6, "0")}`;
}

interface KeyTotals {
  requests: number;
  input: number;
  cached: number;
  write: number;
  output: number;
  costFemto: bigint;
}

/** Usage and cost per client key, from the gateway's ledger and a price table. */
/** Exact cost of one entry in 1e-15 dollars. Cache prices default to the input price. */
function costOf(e: LedgerEntry, price: ModelPrice): bigint {
  return (
    BigInt(e.inputTokens) * nano(price.input) +
    BigInt(e.cachedInputTokens) * nano(price.cachedInput ?? price.input) +
    BigInt(e.cacheWriteTokens) * nano(price.cacheWrite ?? price.input) +
    BigInt(e.outputTokens) * nano(price.output)
  );
}

export function usageTable(
  entries: readonly LedgerEntry[],
  prices: Readonly<Record<string, ModelPrice>>,
): string {
  const byKey = new Map<string, KeyTotals>();
  let estimated = 0;
  let unpriced = 0;
  let fallbacks = 0;
  let cacheHits = 0;
  let savedFemto = 0n;
  for (const e of entries) {
    // Own properties only: a model named "constructor" must not find Object.prototype.constructor.
    const price = e.model !== null && Object.hasOwn(prices, e.model) ? prices[e.model] : undefined;
    if (e.source === "cache") {
      // A cache hit was not billed: its tokens are what it saved, reported apart from the totals.
      cacheHits++;
      if (price !== undefined) savedFemto += costOf(e, price);
      continue;
    }
    const totals = byKey.get(e.key) ?? {
      requests: 0,
      input: 0,
      cached: 0,
      write: 0,
      output: 0,
      costFemto: 0n,
    };
    totals.requests++;
    totals.input += e.inputTokens;
    totals.cached += e.cachedInputTokens;
    totals.write += e.cacheWriteTokens;
    totals.output += e.outputTokens;
    const tokens = e.inputTokens + e.cachedInputTokens + e.cacheWriteTokens + e.outputTokens;
    if (price === undefined) {
      if (tokens > 0) unpriced++;
    } else {
      totals.costFemto += costOf(e, price);
    }
    if (e.source === "estimate") estimated++;
    if (e.fallback && e.source !== "none") fallbacks++;
    byKey.set(e.key, totals);
  }

  const rows = [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, t]) =>
        `| ${key} | ${t.requests} | ${t.input} | ${t.cached} | ${t.write} | ${t.output} | ${dollars(t.costFemto)} |`,
    );
  return [
    `${entries.length} requests in the ledger.`,
    "",
    "| key | requests | input tokens | cached input | cache writes | output tokens | cost $ |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `- ${estimated} with estimated token counts (the reply reported no usage); their tokens and cost are estimates.`,
    `- ${unpriced} with no price for their model; their tokens are counted, their cost is not.`,
    `- ${fallbacks} ended at a different provider than the one tried first, which usually means paying for input the first provider had cached.`,
    `- ${cacheHits} answered from the gateway's cache, not billed and not in the table; at list prices they would have cost $${dollars(savedFemto)}.`,
  ].join("\n");
}
