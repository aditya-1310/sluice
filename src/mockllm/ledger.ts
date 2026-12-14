/** One request as the provider saw it. */
export interface LedgerEntry {
  requestId: string;
  /** HTTP status sent, or 499 when the client left before the reply finished. */
  status: number;
  promptTokens: number;
  /** Tokens actually put on the wire. */
  completionTokens: number;
  /** True when the reply did not reach its end (hang or client disconnect). */
  truncated: boolean;
}

export interface LedgerTotals {
  requests: number;
  byStatus: Record<string, number>;
  promptTokens: number;
  completionTokens: number;
}

/**
 * The provider's own record of what it served. It is the reference the
 * gateway's cost ledger is reconciled against: after any run, however many
 * faults were injected, the two must agree.
 */
export class Ledger {
  #entries: LedgerEntry[] = [];

  record(entry: LedgerEntry): void {
    this.#entries.push(entry);
  }

  entries(): readonly LedgerEntry[] {
    return this.#entries;
  }

  totals(): LedgerTotals {
    const totals: LedgerTotals = { requests: 0, byStatus: {}, promptTokens: 0, completionTokens: 0 };
    for (const entry of this.#entries) {
      totals.requests++;
      totals.byStatus[entry.status] = (totals.byStatus[entry.status] ?? 0) + 1;
      totals.promptTokens += entry.promptTokens;
      totals.completionTokens += entry.completionTokens;
    }
    return totals;
  }

  reset(): void {
    this.#entries = [];
  }
}
