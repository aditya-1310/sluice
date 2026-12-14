import { readFileSync } from "node:fs";
import { asObject, isInteger, isNumber, rejectUnknownKeys, requireThat } from "../validate.ts";

export type Arrival = "constant" | "poisson";

/** One benchmark run, described completely enough to repeat it. */
export interface Scenario {
  name: string;
  /** Full URL of the chat completions endpoint: the mock itself, or the gateway in front of it. */
  url: string;
  /** Requests started per second, whatever the target does. */
  rate: number;
  durationS: number;
  /** Requests scheduled in the first `warmupS` seconds are sent but left out of the results. */
  warmupS: number;
  arrival: Arrival;
  seed: number;
  stream: boolean;
  /** Ask the provider for a usage chunk at the end of a stream. */
  includeUsage: boolean;
  model: string;
  promptWords: number;
  timeoutMs: number;
  /** Safety cap. A request that would exceed it is recorded as dropped instead of being delayed. */
  maxInFlight: number;
  /**
   * When set, each request uses one of this many different prompts, picked at random from the seed,
   * so some prompts repeat (for cache runs). When null, every request sends the same prompt.
   */
  distinctPrompts?: number | null;
}

const defaults = {
  warmupS: 0,
  arrival: "constant",
  seed: 1,
  stream: false,
  includeUsage: false,
  model: "mock-model",
  promptWords: 50,
  timeoutMs: 30_000,
  maxInFlight: 10_000,
  distinctPrompts: null,
} satisfies Partial<Scenario>;

const allowedKeys = ["name", "url", "rate", "durationS", ...Object.keys(defaults)];

export function validateScenario(raw: unknown): Scenario {
  const input = asObject(raw, "scenario");
  rejectUnknownKeys(input, allowedKeys, "scenario");
  const s: Record<string, unknown> = { ...defaults, ...input };

  const { name, url, rate, durationS, warmupS, arrival, seed, stream, includeUsage } = s;
  const { model, promptWords, timeoutMs, maxInFlight, distinctPrompts } = s;
  requireThat(typeof name === "string" && name !== "", "name", "must be a non-empty string");
  requireThat(
    typeof url === "string" && /^https?:\/\//.test(url),
    "url",
    "must start with http:// or https://",
  );
  requireThat(isNumber(rate) && rate > 0, "rate", "must be greater than 0");
  requireThat(isNumber(durationS) && durationS > 0, "durationS", "must be greater than 0");
  requireThat(
    isNumber(warmupS) && warmupS >= 0 && warmupS < durationS,
    "warmupS",
    "must be 0 or more and less than durationS",
  );
  requireThat(arrival === "constant" || arrival === "poisson", "arrival", 'must be "constant" or "poisson"');
  requireThat(isInteger(seed) && seed >= 0, "seed", "must be a whole number, 0 or more");
  requireThat(typeof stream === "boolean", "stream", "must be true or false");
  requireThat(typeof includeUsage === "boolean", "includeUsage", "must be true or false");
  requireThat(typeof model === "string" && model !== "", "model", "must be a non-empty string");
  requireThat(isInteger(promptWords) && promptWords >= 1, "promptWords", "must be a whole number, 1 or more");
  requireThat(isNumber(timeoutMs) && timeoutMs > 0, "timeoutMs", "must be greater than 0");
  requireThat(isInteger(maxInFlight) && maxInFlight >= 1, "maxInFlight", "must be a whole number, 1 or more");
  requireThat(
    distinctPrompts === null || (isInteger(distinctPrompts) && distinctPrompts >= 1),
    "distinctPrompts",
    "must be a whole number, 1 or more, or null",
  );

  return {
    name,
    url,
    rate,
    durationS,
    warmupS,
    arrival,
    seed,
    stream,
    includeUsage,
    model,
    promptWords,
    timeoutMs,
    maxInFlight,
    distinctPrompts: distinctPrompts as number | null,
  };
}

export function loadScenario(path: string): Scenario {
  return validateScenario(JSON.parse(readFileSync(path, "utf8")));
}
