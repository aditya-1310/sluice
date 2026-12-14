export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerSettings {
  /** Failures in a row that open the breaker. 0 turns the breaker off. */
  failureThreshold: number;
  /** How long an open breaker keeps the provider out before letting a probe through. */
  openMs: number;
}

/**
 * Stops sending traffic to a provider that keeps failing, and checks back
 * later with a single request instead of all of them at once.
 *
 * closed -> (threshold failures in a row) -> open -> (openMs passes) -> half_open
 * half_open -> (the probe succeeds) -> closed, or (the probe fails) -> open again
 */
export class CircuitBreaker {
  readonly #settings: BreakerSettings;
  readonly #now: () => number;
  #state: BreakerState = "closed";
  #failuresInARow = 0;
  #openedAt = 0;
  #probeInFlight = false;

  constructor(settings: BreakerSettings, now: () => number = () => performance.now()) {
    this.#settings = settings;
    this.#now = now;
  }

  state(): BreakerState {
    return this.#state;
  }

  /** Whether a request could be sent now. Unlike `allow`, it reserves nothing. */
  available(): boolean {
    if (this.#state === "closed") return true;
    if (this.#state === "half_open") return !this.#probeInFlight;
    return this.#now() - this.#openedAt >= this.#settings.openMs;
  }

  /** Asks to send one request. When half-open, a true answer makes this request the probe. */
  allow(): boolean {
    if (!this.available()) return false;
    if (this.#state === "open") this.#state = "half_open";
    if (this.#state === "half_open") this.#probeInFlight = true;
    return true;
  }

  onSuccess(): void {
    this.#state = "closed";
    this.#failuresInARow = 0;
    this.#probeInFlight = false;
  }

  onFailure(): void {
    if (this.#settings.failureThreshold === 0) return;
    this.#failuresInARow++;
    if (this.#state === "half_open" || this.#failuresInARow >= this.#settings.failureThreshold) {
      this.#state = "open";
      this.#openedAt = this.#now();
    }
    this.#probeInFlight = false;
  }

  /** The request ended without saying anything about the provider (a 429, or the client left). */
  release(): void {
    this.#probeInFlight = false;
  }
}
