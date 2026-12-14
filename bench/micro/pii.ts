/**
 * Micro-benchmark: the time masking adds to a request, and unmasking to a reply.
 * Run with: node bench/micro/pii.ts [--out samples.json [--append]]
 *
 * With --out, the raw per-run numbers are saved for `node src/bin/report.ts compare` (see samples.ts).
 *
 * Reports microseconds per call for a request with and without personal data, and for unmasking a
 * whole reply and a streamed one. Compare runs on the same machine only.
 */
import { maskRequest, type PiiKind, SseUnmasker, unmaskBody } from "../../src/gateway/pii.ts";
import { sampleOutput } from "./samples.ts";

const output = sampleOutput("us per call");

const KINDS: PiiKind[] = ["email", "phone", "card", "ssn", "ip"];
const ROUNDS = 7;

const filler =
  "The quarterly report shows steady growth across all regions, with costs under control. ".repeat(20);
const clean = Buffer.from(JSON.stringify({ model: "m", messages: [{ role: "user", content: filler }] }));
const personal = Buffer.from(
  JSON.stringify({
    model: "m",
    messages: [
      {
        role: "user",
        content: `${filler} Contact ann@example.com or +1 415-555-0132, card 4111 1111 1111 1111.`,
      },
    ],
  }),
);
const { mapping } = maskRequest(personal, "openai", KINDS);
const reply = Buffer.from(
  JSON.stringify({
    choices: [{ message: { content: `${filler} I will write to <EMAIL_1> and call <PHONE_1>.` } }],
  }),
);
const events = filler
  .split(" ")
  .concat(["<EMA", "IL_1>", "and", "<PHONE_1>."])
  .map((word) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${word} ` } }] })}\n\n`)
  .join("");
const stream = Buffer.from(`${events}data: [DONE]\n\n`);

function measure(name: string, bytes: number, fn: () => void) {
  const iterations = 2000;
  const run = () => {
    const startedAt = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) fn();
    return Number(process.hrtime.bigint() - startedAt) / iterations / 1000;
  };
  run();
  const runs = Array.from({ length: ROUNDS }, run);
  output.record(name, runs);
  const samples = [...runs].sort((a, b) => a - b);
  const median = samples[Math.floor(ROUNDS / 2)] as number;
  console.log(`${name.padEnd(34)} ${median.toFixed(1).padStart(8)} us   (${(bytes / 1024).toFixed(1)} KiB)`);
}

console.log(`node ${process.version}, median of ${ROUNDS} runs`);
measure("mask: request with nothing to mask", clean.length, () => maskRequest(clean, "openai", KINDS));
measure("mask: request with personal data", personal.length, () => maskRequest(personal, "openai", KINDS));
measure("unmask: whole reply", reply.length, () => unmaskBody(reply, "application/json", mapping));
measure("unmask: stream", stream.length, () => {
  const u = new SseUnmasker(mapping, "openai");
  u.push(stream);
  u.end();
});
output.save();
