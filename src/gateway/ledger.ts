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
  source: "provider" | "estimate" | "none";
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  attempts: number;
  /** The answer came from a different provider than the first one tried. */
  fallback: boolean;
}

/**
 * Appends entries to a JSON-lines file in batches, off the request path
 * (docs/adr/0005-limits-and-ledger.md).
 */
export class LedgerWriter {
  readonly #path: string;
  readonly #timer: NodeJS.Timeout;
  #pending: string[] = [];
  /** Writes are chained so that batches land in order. */
  #writing: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(path: string, flushEveryMs = 1000) {
    this.#path = path;
    // Open the file now, so that a bad path stops the gateway at startup rather than surfacing at the
    // first write, after requests have already been served without being recorded.
    closeSync(openSync(path, "a"));
    this.#timer = setInterval(() => void this.flush(), flushEveryMs);
    // The ledger must not be what keeps a process alive.
    this.#timer.unref();
  }

  record(entry: LedgerEntry): void {
    this.#pending.push(`${JSON.stringify(entry)}\n`);
  }

  flush(): Promise<void> {
    if (this.#pending.length > 0) {
      const batch = this.#pending.join("");
      this.#pending = [];
      this.#writing = this.#writing.then(() => appendFile(this.#path, batch));
    }
    return this.#writing;
  }

  async close(): Promise<void> {
    if (this.#closed) return this.#writing;
    this.#closed = true;
    clearInterval(this.#timer);
    return this.flush();
  }
}
