import http from "node:http";
import https from "node:https";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { captureEnv } from "../envinfo/capture.ts";
import { SseParser } from "../sse/parser.ts";
import { fnv1a, mulberry32 } from "../stats/rng.ts";
import { summarize } from "../stats/summary.ts";
import type { Outcome, Result } from "./result.ts";
import type { Scenario } from "./scenario.ts";
import { buildSchedule } from "./schedule.ts";

/** Below this gap the dispatcher polls instead of using a timer, because timers are only accurate to about 1 ms. */
const POLL_BELOW_MS = 2;
/** How often Node samples the event loop to see whether it is keeping up. */
const LOOP_TICK_MS = 1;

/**
 * The exact body of a request. With `distinctPrompts`, prompt `variant` differs from the others by one
 * word. Exported so other tools can send the same body.
 */
export function requestBody(scenario: Scenario, variant: number | null = null): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: scenario.model,
      stream: scenario.stream,
      ...(scenario.stream && scenario.includeUsage ? { stream_options: { include_usage: true } } : {}),
      messages: [
        {
          role: "user",
          content:
            Array(scenario.promptWords).fill("word").join(" ") +
            (variant === null ? "" : ` variant ${variant}`),
        },
      ],
    }),
  );
}

/** What one stream event means for the measurement. */
function classifyStreamEvent(event: string): "content" | "other" | "bad" {
  if (event === "") return "other";
  let chunk: { error?: unknown; choices?: { delta?: { content?: unknown } }[] } | null;
  try {
    chunk = JSON.parse(event);
  } catch {
    return "bad";
  }
  if (typeof chunk !== "object" || chunk === null || chunk.error !== undefined) return "bad";
  // Providers open a stream with a chunk that only names the role. That is not a token.
  const content = chunk.choices?.[0]?.delta?.content;
  return typeof content === "string" && content !== "" ? "content" : "other";
}

function isChatCompletion(body: Buffer): boolean {
  try {
    const reply: { error?: unknown; choices?: unknown } | null = JSON.parse(body.toString("utf8"));
    return reply?.error === undefined && Array.isArray(reply?.choices) && reply.choices.length > 0;
  } catch {
    return false;
  }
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
export async function runScenario(
  scenario: Scenario,
  /** Sent with every request but never stored in the result, so a key can go here. */
  extraHeaders: Record<string, string> = {},
): Promise<Result> {
  const offsetsMs = buildSchedule(scenario);
  const count = offsetsMs.length;
  const env = captureEnv();

  const target = new URL(scenario.url);
  const transport = target.protocol === "https:" ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: Number.POSITIVE_INFINITY });
  const { distinctPrompts = null } = scenario;
  const bodies = new Map<number | null, Buffer>();
  /** Request i always gets the same prompt for a given seed, so runs can be repeated exactly. */
  const bodyFor = (i: number) => {
    const variant =
      distinctPrompts === null
        ? null
        : Math.floor(mulberry32(fnv1a(`${scenario.seed}:${i}`))() * distinctPrompts);
    let body = bodies.get(variant);
    if (body === undefined) {
      body = requestBody(scenario, variant);
      bodies.set(variant, body);
    }
    return body;
  };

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
      let deadline: NodeJS.Timeout | undefined;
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

      const body = bodyFor(i);
      const lagMs = performance.now() - intendedAt;
      lagUs[i] = lagMs * 1000;
      let req: http.ClientRequest;
      try {
        req = transport.request(target, {
          method: "POST",
          agent,
          headers: {
            "content-type": "application/json",
            "content-length": body.length,
            "x-request-id": `${scenario.seed}-${i}`,
            ...extraHeaders,
          },
        });
      } catch {
        // Node refuses some requests outright, for example an invalid header value.
        finish("no_response");
        return;
      }
      // The deadline counts from the intended send time, like every other measurement.
      deadline = setTimeout(
        () => {
          finish("timeout");
          req.destroy();
        },
        Math.max(0, scenario.timeoutMs - lagMs),
      );

      req.on("error", () => finish(responseStarted ? "stream_truncated" : "no_response"));
      req.on("response", (res) => {
        responseStarted = true;
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.resume();
          res.on("close", () => finish(outcomeForStatus(status)));
          return;
        }
        res.on("error", () => finish("stream_truncated"));
        // "close" also follows a clean "end"; by then finish() has already run and ignores this call.
        res.on("close", () => finish("stream_truncated"));

        if (!scenario.stream) {
          // Without streaming, the headers are the first sign of the reply.
          const headersAt = performance.now();
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            finish(isChatCompletion(Buffer.concat(chunks)) ? "ok" : "bad_reply", headersAt),
          );
          return;
        }

        const parser = new SseParser();
        let firstTokenAt = -1;
        let sawDone = false;
        let sawBadEvent = false;
        res.on("data", (chunk: Buffer) => {
          for (const event of parser.push(chunk)) {
            if (event === "[DONE]") {
              sawDone = true;
              continue;
            }
            const kind = classifyStreamEvent(event);
            if (kind === "bad") sawBadEvent = true;
            else if (kind === "content" && firstTokenAt < 0) firstTokenAt = performance.now();
          }
        });
        res.on("end", () => {
          if (!sawDone) finish("stream_truncated");
          else if (sawBadEvent || firstTokenAt < 0) finish("bad_reply");
          else finish("ok", firstTokenAt);
        });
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
