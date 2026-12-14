import { closeSync, openSync } from "node:fs";
import { appendFile } from "node:fs/promises";

/** One forwarded request, as written to the ledger file (one JSON object per line). */
export interface LedgerEntry {
  time: string;
  /** The client key's id. */
  key: string;
  requestId: string | null;
  /** The provider that gave the final answer, or the last one tried. */
  target: string | null;
  model: string | null;
  /** The status sent to the client, or 0 if the connection ended before any. */
  status: number;
  /**
   * provider: counts reported by the provider. estimate: a successful reply that reported none, so the
   * gateway's own estimate is recorded. none: no successful reply, nothing billed.
   */
  source: "provider" | "estimate" | "none" | "cache";
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  attempts: number;
  /** The answer came from a different provider than the first one tried. */
  fallback: boolean;
  /**
   * Present when the answer came from the cache. The token counts are then those of the stored reply:
   * what the hit saved, not what was billed.
   */
  cacheHit?: "exact" | "semantic";
}

/** Lines kept in memory while writes are failing. Past this the oldest are dropped, and counted. */
const MAX_PENDING_LINES = 100_000;

/**
 * Appends entries to a JSON-lines file in batches, off the request path
 * (docs/adr/0005-limits-and-ledger.md). A failed write is reported and retried
 * with the next batch; it never takes the gateway down.
 */
export class LedgerWriter {
  readonly #path: string;
  readonly #timer: NodeJS.Timeout;
  readonly #onError: (error: unknown) => void;
  #pending: string[] = [];
  /** Writes are chained so that batches land in order. */
  #writing: Promise<void> = Promise.resolve();
  #closed = false;
  #dropped = 0;

  constructor(
    path: string,
    flushEveryMs = 1000,
    onError: (error: unknown) => void = (error) => console.error(`ledger write failed: ${String(error)}`),
  ) {
    this.#path = path;
    this.#onError = onError;
    // Open the file now, so that a bad path stops the gateway at startup rather than surfacing at the
    // first write, after requests have already been served without being recorded.
    closeSync(openSync(path, "a"));
    this.#timer = setInterval(() => void this.flush(), flushEveryMs);
    // The ledger must not be what keeps a process alive.
    this.#timer.unref();
  }

  record(entry: LedgerEntry): void {
    this.#pending.push(`${JSON.stringify(entry)}\n`);
    if (this.#pending.length > MAX_PENDING_LINES) {
      this.#pending.shift();
      this.#dropped++;
    }
  }

  /** Lines lost because writes kept failing for longer than the buffer could hold. */
  dropped(): number {
    return this.#dropped;
  }

  /** Writes what is pending. Never rejects: a failure is reported and the lines are kept for the next try. */
  flush(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      if (this.#pending.length === 0) return;
      const batch = this.#pending;
      this.#pending = [];
      try {
        await appendFile(this.#path, batch.join(""));
      } catch (error) {
        this.#pending = batch.concat(this.#pending);
        this.#onError(error);
      }
    });
    return this.#writing;
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      clearInterval(this.#timer);
    }
    return this.flush();
  }
}
