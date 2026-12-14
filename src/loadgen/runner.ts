import http from "node:http";
import https from "node:https";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { captureEnv } from "../envinfo/capture.ts";
import { SseParser } from "../sse/parser.ts";
import { summarize } from "../stats/summary.ts";
import type { Outcome, Result } from "./result.ts";
import type { Scenario } from "./scenario.ts";
import { buildSchedule } from "./schedule.ts";

/** Below this gap the dispatcher polls instead of using a timer, because timers are only accurate to about 1 ms. */
const POLL_BELOW_MS = 2;
/** How often Node samples the event loop to see whether it is keeping up. */
const LOOP_TICK_MS = 1;

function requestBody(scenario: Scenario): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: scenario.model,
      stream: scenario.stream,
      ...(scenario.stream && scenario.includeUsage ? { stream_options: { include_usage: true } } : {}),
      messages: [{ role: "user", content: Array(scenario.promptWords).fill("word").join(" ") }],
    }),
  );
}

function outcomeForStatus(status: number): Outcome {
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  return "http_other";
}

/**
 * Runs one scenario and returns its measurements.
 *
 * Two rules keep the numbers honest:
 * 1. Requests are sent on the pre-computed schedule whether or not earlier
 *    replies have arrived (open loop).
 * 2. Latency is measured from the *intended* send time. If the generator
 *    itself runs late, that delay is part of what a real user would have
 *    waited, and it is also reported separately as scheduling lag.
 */
export async function runScenario(scenario: Scenario): Promise<Result> {
  const offsetsMs = buildSchedule(scenario);
  const count = offsetsMs.length;
  const env = captureEnv();

  const target = new URL(scenario.url);
  const transport = target.protocol === "https:" ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: Number.POSITIVE_INFINITY });
  const body = requestBody(scenario);

  // One slot per request, written only by that request, read after the run.
  const outcomes: (Outcome | undefined)[] = new Array(count);
  const ttftUs = new Float64Array(count);
  const totalUs = new Float64Array(count);
  const lagUs = new Float64Array(count);
  let inFlight = 0;
  let peakInFlight = 0;

  /** Sends request `i`. Resolves when it has finished in any way; never rejects. */
  const send = (i: number, intendedAt: number) =>
    new Promise<void>((resolve) => {
      let responseStarted = false;
      const finish = (outcome: Outcome, firstTokenAt = 0) => {
        if (outcomes[i] !== undefined) return;
        clearTimeout(deadline);
        outcomes[i] = outcome;
        if (outcome === "ok") {
          ttftUs[i] = (firstTokenAt - intendedAt) * 1000;
          totalUs[i] = (performance.now() - intendedAt) * 1000;
        }
        inFlight--;
        resolve();
      };

      lagUs[i] = (performance.now() - intendedAt) * 1000;
      const req = transport.request(target, {
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          "x-request-id": `${scenario.seed}-${i}`,
        },
      });
      const deadline = setTimeout(() => {
        finish("timeout");
        req.destroy();
      }, scenario.timeoutMs);

      req.on("error", () => finish(responseStarted ? "stream_truncated" : "connect_error"));
      req.on("response", (res) => {
        responseStarted = true;
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.resume();
          res.on("close", () => finish(outcomeForStatus(status)));
          return;
        }
        // Without streaming, the headers are the first sign of the reply.
        let firstTokenAt = scenario.stream ? -1 : performance.now();
        let sawEnd = !scenario.stream;
        const parser = scenario.stream ? new SseParser() : undefined;
        res.on("data", (chunk: Buffer) => {
          if (parser === undefined) return;
          for (const event of parser.push(chunk)) {
            if (event === "[DONE]") sawEnd = true;
            else if (firstTokenAt < 0) firstTokenAt = performance.now();
          }
        });
        res.on("end", () => finish(sawEnd && firstTokenAt >= 0 ? "ok" : "stream_truncated", firstTokenAt));
        res.on("error", () => finish("stream_truncated"));
        // "close" also follows a clean "end"; by then finish() has already run and ignores this call.
        res.on("close", () => finish("stream_truncated"));
      });
      req.end(body);
    });

  const loopDelay = monitorEventLoopDelay({ resolution: LOOP_TICK_MS });
  loopDelay.enable();
  const startedAt = new Date().toISOString();
  // A short lead so that request 0 is not already late when the loop starts.
  const startAt = performance.now() + 10;
  const pending: Promise<void>[] = [];

  await new Promise<void>((allDispatched) => {
    let next = 0;
    const dispatchDue = () => {
      const now = performance.now();
      while (next < count && startAt + (offsetsMs[next] as number) <= now) {
        const i = next++;
        if (inFlight >= scenario.maxInFlight) {
          outcomes[i] = "dropped";
          continue;
        }
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        pending.push(send(i, startAt + (offsetsMs[i] as number)));
      }
      if (next >= count) {
        allDispatched();
        return;
      }
      const waitMs = startAt + (offsetsMs[next] as number) - performance.now();
      if (waitMs > POLL_BELOW_MS) setTimeout(dispatchDue, waitMs - 1);
      else setImmediate(dispatchDue);
    };
    dispatchDue();
  });
  await Promise.all(pending);

  const wallS = (performance.now() - startAt) / 1000;
  loopDelay.disable();
  agent.destroy();

  const warmupMs = scenario.warmupS * 1000;
  const counts: Partial<Record<Outcome, number>> = {};
  const okTtft: number[] = [];
  const okTotal: number[] = [];
  const sentLag: number[] = [];
  let measured = 0;
  for (let i = 0; i < count; i++) {
    if ((offsetsMs[i] as number) < warmupMs) continue;
    measured++;
    const outcome = outcomes[i] as Outcome;
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (outcome !== "dropped") sentLag.push(lagUs[i] as number);
    if (outcome === "ok") {
      okTtft.push(ttftUs[i] as number);
      okTotal.push(totalUs[i] as number);
    }
  }
  // Node records the time between ticks, so a perfectly idle loop reads as one tick, not zero.
  // Subtract the tick so that 0 means "no delay".
  const delayMs = (ns: number) => Math.max(0, ns / 1e6 - LOOP_TICK_MS);

  return {
    schemaVersion: 1,
    scenario,
    env,
    startedAt,
    wallS,
    scheduled: count,
    measured,
    outcomes: counts,
    achievedRps: (counts.ok ?? 0) / (scenario.durationS - scenario.warmupS),
    peakInFlight,
    ttftUs: summarize(okTtft),
    totalUs: summarize(okTotal),
    schedLagUs: summarize(sentLag),
    loopDelayMs: {
      p50: delayMs(loopDelay.percentile(50)),
      p99: delayMs(loopDelay.percentile(99)),
      max: delayMs(loopDelay.max),
    },
  };
}
