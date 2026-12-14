import { mulberry32 } from "../stats/rng.ts";
import type { Arrival } from "./scenario.ts";

export interface ScheduleSpec {
  rate: number;
  durationS: number;
  arrival: Arrival;
  seed: number;
}

/**
 * Decides, before the run starts, when every request will be sent. Returns
 * offsets from the start of the run in milliseconds, in ascending order.
 *
 * Fixing the send times up front is what makes the load "open loop": a slow
 * reply cannot push later requests back. A closed loop (send, wait, send)
 * quietly lowers the load whenever the target slows down and so hides the
 * worst latencies. That error is known as coordinated omission.
 *
 * - "constant": evenly spaced.
 * - "poisson": random gaps with the same average rate, which is closer to how
 *   independent users arrive and produces short bursts.
 */
export function buildSchedule(spec: ScheduleSpec): number[] {
  const { rate, durationS, arrival, seed } = spec;
  if (!(rate > 0)) throw new RangeError("rate must be greater than 0");
  if (!(durationS > 0)) throw new RangeError("duration must be greater than 0");
  const durationMs = durationS * 1000;
  const offsets: number[] = [];

  if (arrival === "constant") {
    const count = Math.floor(rate * durationS + 1e-9);
    for (let i = 0; i < count; i++) offsets.push((i * 1000) / rate);
    return offsets;
  }
  if (arrival === "poisson") {
    const next = mulberry32(seed);
    const meanGapMs = 1000 / rate;
    // Gaps between Poisson arrivals follow an exponential distribution.
    for (let t = -Math.log(1 - next()) * meanGapMs; t < durationMs; t += -Math.log(1 - next()) * meanGapMs) {
      offsets.push(t);
    }
    return offsets;
  }
  throw new RangeError(`unknown arrival pattern "${String(arrival)}"`);
}
