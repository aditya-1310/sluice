import { fnv1a, mulberry32 } from "../stats/rng.ts";
import { asObject, isInteger, isNumber, rejectUnknownKeys, requireThat } from "../validate.ts";

/** An inclusive whole-number range. `min === max` means a fixed value. */
export interface Range {
  min: number;
  max: number;
}

/** How the fake provider behaves. Loaded from a JSON file; every field is optional there. */
export interface Profile {
  seed: number;
  /** Delay before the first token. */
  ttftMs: Range;
  /** Gap between tokens after the first. */
  tokenIntervalMs: Range;
  /** Length of the reply. */
  outputTokens: Range;
  /** Share of requests answered with HTTP 503 before any token. */
  errorRate: number;
  /** Share of requests answered with HTTP 429 and a Retry-After header. */
  rateLimitRate: number;
  /** Share of requests that stall partway and then lose their connection. */
  hangRate: number;
  /** Share of requests whose first token is delayed by an extra `spikeMs`. */
  spikeRate: number;
  spikeMs: number;
  /** How long a hung request stalls before the connection is cut. */
  hangMs: number;
}

export const defaultProfile: Profile = {
  seed: 1,
  ttftMs: { min: 200, max: 200 },
  tokenIntervalMs: { min: 10, max: 10 },
  outputTokens: { min: 50, max: 50 },
  errorRate: 0,
  rateLimitRate: 0,
  hangRate: 0,
  spikeRate: 0,
  spikeMs: 1000,
  hangMs: 5000,
};

const rateFields = ["errorRate", "rateLimitRate", "hangRate", "spikeRate"] as const;

function checkRange(value: unknown, field: string, lowest: number): Range {
  const range = asObject(value, field);
  rejectUnknownKeys(range, ["min", "max"], field);
  const { min, max } = range;
  requireThat(isInteger(min) && isInteger(max), field, "needs whole-number min and max");
  requireThat(min >= lowest, field, `min must be at least ${lowest}`);
  requireThat(max >= min, field, "max must not be below min");
  return { min, max };
}

/** Fills in defaults and rejects settings that cannot work. */
export function validateProfile(raw: unknown): Profile {
  const input = asObject(raw, "profile");
  rejectUnknownKeys(input, Object.keys(defaultProfile), "profile");
  const merged: Record<string, unknown> = { ...defaultProfile, ...input };

  const { seed, spikeMs, hangMs } = merged;
  requireThat(isInteger(seed) && seed >= 0, "seed", "must be a whole number, 0 or more");
  requireThat(isInteger(spikeMs) && spikeMs >= 0, "spikeMs", "must be a whole number, 0 or more");
  requireThat(isInteger(hangMs) && hangMs >= 0, "hangMs", "must be a whole number, 0 or more");

  const profile: Profile = {
    seed,
    ttftMs: checkRange(merged.ttftMs, "ttftMs", 0),
    tokenIntervalMs: checkRange(merged.tokenIntervalMs, "tokenIntervalMs", 0),
    outputTokens: checkRange(merged.outputTokens, "outputTokens", 1),
    errorRate: 0,
    rateLimitRate: 0,
    hangRate: 0,
    spikeRate: 0,
    spikeMs,
    hangMs,
  };
  let totalRate = 0;
  for (const field of rateFields) {
    const rate = merged[field];
    requireThat(isNumber(rate) && rate >= 0 && rate <= 1, field, "must be between 0 and 1");
    profile[field] = rate;
    totalRate += rate;
  }
  requireThat(totalRate <= 1 + 1e-9, "fault rates", "sum to more than 1");
  return profile;
}

export type Fault = "none" | "error" | "rate_limit" | "hang" | "spike";

/** Everything the mock will do for one request, decided before it does any of it. */
export interface Script {
  fault: Fault;
  ttftMs: number;
  tokenIntervalMs: number;
  outputTokens: number;
  /** For a hang: how many tokens are sent before the stall. Always fewer than `outputTokens`. */
  hangAfter: number;
}

function pickFault(profile: Profile, roll: number): Fault {
  let edge = profile.errorRate;
  if (roll < edge) return "error";
  edge += profile.rateLimitRate;
  if (roll < edge) return "rate_limit";
  edge += profile.hangRate;
  if (roll < edge) return "hang";
  edge += profile.spikeRate;
  if (roll < edge) return "spike";
  return "none";
}

/**
 * The script depends only on the profile's seed and the request id, not on
 * arrival order or timing. That is what makes paired runs fair: request
 * "7-42" gets the same delay and the same reply length whether it reaches the
 * mock directly or through the gateway.
 *
 * The random draws always happen in the same order, so changing a fault rate
 * changes which requests fail but not the timing of the ones that succeed.
 */
export function scriptFor(profile: Profile, requestId: string): Script {
  const next = mulberry32(fnv1a(`${profile.seed}:${requestId}`));
  const within = (range: Range) => range.min + Math.floor(next() * (range.max - range.min + 1));

  const fault = pickFault(profile, next());
  const ttftMs = within(profile.ttftMs);
  const tokenIntervalMs = within(profile.tokenIntervalMs);
  const outputTokens = within(profile.outputTokens);
  const hangAfter = Math.floor(next() * outputTokens);
  return { fault, ttftMs, tokenIntervalMs, outputTokens, hangAfter };
}
