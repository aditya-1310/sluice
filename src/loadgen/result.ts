import type { EnvInfo } from "../envinfo/capture.ts";
import type { Summary } from "../stats/summary.ts";
import type { Scenario } from "./scenario.ts";

/**
 * How one request ended. Only "ok" requests contribute latency samples.
 * - no_response: failed before any response headers arrived (refused, reset, DNS).
 * - stream_truncated: a 200 reply started but the connection broke before its end.
 * - bad_reply: a complete 200 reply that was not a usable answer (an error frame, invalid JSON, no content).
 * - dropped: never sent, because the in-flight cap was reached.
 */
export const OUTCOMES = [
  "ok",
  "http_429",
  "http_5xx",
  "http_other",
  "timeout",
  "no_response",
  "stream_truncated",
  "bad_reply",
  "dropped",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Everything one run produced. Written to disk as JSON and never edited by hand. */
export interface Result {
  schemaVersion: 1;
  scenario: Scenario;
  env: EnvInfo;
  startedAt: string;
  wallS: number;
  /** Requests in the schedule, warm-up included. */
  scheduled: number;
  /** Requests scheduled after the warm-up. Every number below covers only these. */
  measured: number;
  /** Count per outcome; outcomes that did not occur are left out. */
  outcomes: Partial<Record<Outcome, number>>;
  /** Successful requests per second over the measured window. */
  achievedRps: number;
  peakInFlight: number;
  /**
   * Time to first token, from the moment the request was *supposed* to be sent.
   * For streams: the first data event. Without streaming: the response headers.
   */
  ttftUs: Summary;
  /** Time until the reply was complete, from the intended send time. */
  totalUs: Summary;
  /** How late the generator actually sent each request. High values mean the generator, not the target, was the bottleneck. */
  schedLagUs: Summary;
  /** How far behind the generator's event loop ran, sampled every 1 ms. 0 means it kept up. */
  loopDelayMs: { p50: number; p99: number; max: number };
}
