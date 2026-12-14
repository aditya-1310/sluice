export interface RetryBudgetSettings {
  /** Retry tokens earned by each new request. 0.1 allows about one retry per ten requests. */
  ratio: number;
  /** Tokens added per second regardless of traffic, so retries still work at low volume. */
  minPerSecond: number;
  /** The most tokens that can be saved up. The budget starts full. */
  max: number;
}

/** Float sums such as ten times 0.1 land just under 1; this keeps them from costing a retry. */
const EPSILON = 1e-9;

/**
 * Limits retries across all requests. When a provider is down, every request
 * fails and wants to retry; without a shared budget the gateway would multiply
 * the load on the provider exactly when it can least take it.
 */
export class RetryBudget {
  readonly #settings: RetryBudgetSettings;
  readonly #now: () => number;
  #tokens: number;
  #refilledAt: number;

  constructor(settings: RetryBudgetSettings, now: () => number = () => performance.now()) {
    this.#settings = settings;
    this.#now = now;
    this.#tokens = settings.max;
    this.#refilledAt = now();
  }

  recordRequest(): void {
    this.#tokens = Math.min(this.#settings.max, this.#tokens + this.#settings.ratio);
  }

  /** Spends one token if there is one. */
  tryWithdraw(): boolean {
    const now = this.#now();
    const refill = ((now - this.#refilledAt) / 1000) * this.#settings.minPerSecond;
    this.#tokens = Math.min(this.#settings.max, this.#tokens + refill);
    this.#refilledAt = now;
    if (this.#tokens < 1 - EPSILON) return false;
    this.#tokens -= 1;
    return true;
  }
}
