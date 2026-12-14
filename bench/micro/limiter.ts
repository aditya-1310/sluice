/**
 * Micro-benchmark: how long the rate limiter takes per request, alone, on one thread.
 * Run with: node bench/micro/limiter.ts [--out samples.json [--append]]
 *
 * With --out, the raw per-run numbers are saved for `node src/bin/report.ts compare` (see samples.ts).
 *
 * Each case is run several times after a warm-up and reports the median of the runs,
 * in nanoseconds per admit-and-settle pair. Numbers from a laptop are only comparable
 * with other numbers from the same laptop.
 */
import { RateLimiter } from "../../src/gateway/limiter.ts";
import { sampleOutput } from "./samples.ts";

const output = sampleOutput("ns per request");

const ROUNDS = 7;
const OPS = 2_000_000;

function measure(name: string, keyCount: number) {
  const keys = Array.from({ length: keyCount }, (_, i) => ({
    id: `key-${i}`,
    rpm: 1_000_000_000,
    tpm: 1_000_000_000,
  }));
  const limiter = new RateLimiter(keys);
  const ids = keys.map((k) => k.id);
  const run = () => {
    const startedAt = process.hrtime.bigint();
    for (let i = 0; i < OPS; i++) {
      const id = ids[i % keyCount] as string;
      limiter.admit(id, 300);
      limiter.settle(id, 300, 120);
    }
    return Number(process.hrtime.bigint() - startedAt) / OPS;
  };
  run(); // warm-up, lets the JIT compile the hot path
  const runs = Array.from({ length: ROUNDS }, run);
  output.record(name, runs);
  const samples = [...runs].sort((a, b) => a - b);
  const median = samples[Math.floor(ROUNDS / 2)] as number;
  console.log(
    `${name.padEnd(28)} median ${median.toFixed(1)} ns/request   (min ${samples[0]?.toFixed(1)}, max ${samples.at(-1)?.toFixed(1)}, ${ROUNDS} runs of ${OPS})`,
  );
}

console.log(`node ${process.version}`);
measure("1 key", 1);
measure("1,000 keys", 1_000);
measure("100,000 keys", 100_000);
output.save();
