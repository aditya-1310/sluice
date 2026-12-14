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

  #refill(): void {
    const now = this.#now();
    this.#level = Math.min(
      this.#perMinute,
      this.#level + ((now - this.#refilledAt) * this.#perMinute) / 60_000,
    );
    this.#refilledAt = now;
  }

  level(): number {
    this.#refill();
    return this.#level;
  }

  /** Takes `amount` only if it is all there. */
  tryTake(amount: number): boolean {
    this.#refill();
    if (this.#level < amount - EPSILON) return false;
    this.#level -= amount;
    return true;
  }

  /** Takes `amount` as long as the bucket is not already in debt, even if that puts it in debt. */
  takeOnCredit(amount: number): boolean {
    this.#refill();
    if (this.#level <= 0) return false;
    this.#level -= amount;
    return true;
  }

  /** Gives back (positive) or charges (negative) after the fact. Never above the allowance. */
  adjust(delta: number): void {
    this.#refill();
    this.#level = Math.min(this.#perMinute, this.#level + delta);
  }

  /** Milliseconds until the level reaches `target`, rounded up; 0 if it already has. */
  msUntil(target: number): number {
    this.#refill();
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

  constructor(keys: readonly KeyLimits[], now: () => number = () => performance.now()) {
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
    // Both limits are checked before either is charged, so a refused request costs nothing.
    if (buckets.rpm !== undefined && buckets.rpm.level() < 1 - EPSILON) {
      return { ok: false, limit: "rpm", retryAfterMs: buckets.rpm.msUntil(1) };
    }
    if (buckets.tpm !== undefined && buckets.tpm.level() <= 0) {
      return { ok: false, limit: "tpm", retryAfterMs: buckets.tpm.msUntil(ANY_TOKENS) };
    }
    buckets.rpm?.tryTake(1);
    buckets.tpm?.takeOnCredit(estimatedTokens);
    return { ok: true };
  }

  /** Admits a request that will use no tokens, such as a cache hit: only the request limit applies. */
  admitRequestOnly(keyId: string): Admission {
    const rpm = this.#buckets.get(keyId)?.rpm;
    if (rpm === undefined) return { ok: true };
    if (!rpm.tryTake(1)) return { ok: false, limit: "rpm", retryAfterMs: rpm.msUntil(1) };
    return { ok: true };
  }

  /** Replaces the estimate taken at admission with the real count. */
  settle(keyId: string, estimatedTokens: number, actualTokens: number): void {
    this.#buckets.get(keyId)?.tpm?.adjust(estimatedTokens - actualTokens);
  }
}
