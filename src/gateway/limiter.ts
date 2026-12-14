/** Absorbs float error so that a bucket refilled to 0.9999999999 still counts as holding 1. */
const EPSILON = 1e-9;

/**
 * Holds up to one minute's allowance and refills continuously. Its level may
 * go below zero when tokens are taken on credit; it then has to refill past
 * zero before anything else is let through.
 */
export class TokenBucket {
  readonly #perMinute: number;
  readonly #now: () => number;
  #level: number;
  #refilledAt: number;

  constructor(perMinute: number, now: () => number = () => performance.now()) {
    this.#perMinute = perMinute;
    this.#now = now;
    this.#level = perMinute;
    this.#refilledAt = now();
  }

  /** Methods take an optional time so that one decision touching several buckets reads the clock once. */
  #refill(now: number): void {
    this.#level = Math.min(
      this.#perMinute,
      this.#level + ((now - this.#refilledAt) * this.#perMinute) / 60_000,
    );
    this.#refilledAt = now;
  }

  level(at: number = this.#now()): number {
    this.#refill(at);
    return this.#level;
  }

  /** Takes `amount` only if it is all there. */
  tryTake(amount: number, at: number = this.#now()): boolean {
    this.#refill(at);
    if (this.#level < amount - EPSILON) return false;
    this.#level -= amount;
    return true;
  }

  /** Takes `amount` as long as the bucket is not already in debt, even if that puts it in debt. */
  takeOnCredit(amount: number, at: number = this.#now()): boolean {
    this.#refill(at);
    if (this.#level <= 0) return false;
    this.#level -= amount;
    return true;
  }

  /** Gives back (positive) or charges (negative) after the fact. Never above the allowance. */
  adjust(delta: number, at: number = this.#now()): void {
    this.#refill(at);
    this.#level = Math.min(this.#perMinute, this.#level + delta);
  }

  /** Milliseconds until the level reaches `target`, rounded up; 0 if it already has. */
  msUntil(target: number, at: number = this.#now()): number {
    this.#refill(at);
    if (this.#level >= target - EPSILON) return 0;
    return Math.ceil(((target - this.#level) * 60_000) / this.#perMinute);
  }
}

export interface KeyLimits {
  id: string;
  /** Requests per minute, or null for no limit. */
  rpm: number | null;
  /** Tokens per minute, or null for no limit. */
  tpm: number | null;
}

export type Admission = { ok: true } | { ok: false; limit: "rpm" | "tpm"; retryAfterMs: number };

/** The smallest amount that counts as "out of debt" when working out how long to wait. */
const ANY_TOKENS = 0.000001;

/**
 * Per-key request and token limits (docs/adr/0005-limits-and-ledger.md).
 * Tokens are taken as an estimate when a request is admitted and corrected
 * with `settle` once the real count is known.
 */
export class RateLimiter {
  readonly #buckets = new Map<string, { rpm?: TokenBucket; tpm?: TokenBucket }>();
  readonly #now: () => number;

  constructor(keys: readonly KeyLimits[], now: () => number = () => performance.now()) {
    this.#now = now;
    for (const { id, rpm, tpm } of keys) {
      if (rpm === null && tpm === null) continue;
      this.#buckets.set(id, {
        ...(rpm === null ? {} : { rpm: new TokenBucket(rpm, now) }),
        ...(tpm === null ? {} : { tpm: new TokenBucket(tpm, now) }),
      });
    }
  }

  admit(keyId: string, estimatedTokens: number): Admission {
    const buckets = this.#buckets.get(keyId);
    if (buckets === undefined) return { ok: true };
    const at = this.#now();
    // Both limits are checked before either is charged, so a refused request costs nothing.
    if (buckets.rpm !== undefined && buckets.rpm.level(at) < 1 - EPSILON) {
      return { ok: false, limit: "rpm", retryAfterMs: buckets.rpm.msUntil(1, at) };
    }
    if (buckets.tpm !== undefined && buckets.tpm.level(at) <= 0) {
      return { ok: false, limit: "tpm", retryAfterMs: buckets.tpm.msUntil(ANY_TOKENS, at) };
    }
    buckets.rpm?.tryTake(1, at);
    buckets.tpm?.takeOnCredit(estimatedTokens, at);
    return { ok: true };
  }

  /** Admits a request that will use no tokens, such as a cache hit: only the request limit applies. */
  admitRequestOnly(keyId: string): Admission {
    const rpm = this.#buckets.get(keyId)?.rpm;
    if (rpm === undefined) return { ok: true };
    const at = this.#now();
    if (!rpm.tryTake(1, at)) return { ok: false, limit: "rpm", retryAfterMs: rpm.msUntil(1, at) };
    return { ok: true };
  }

  /** Replaces the estimate taken at admission with the real count. */
  settle(keyId: string, estimatedTokens: number, actualTokens: number): void {
    this.#buckets.get(keyId)?.tpm?.adjust(estimatedTokens - actualTokens);
  }
}
