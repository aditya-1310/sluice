/**
 * Micro-benchmark: how long the rate limiter takes per request, alone, on one thread.
 * Run with: node bench/micro/limiter.ts [--out samples.json]
 *
 * With --out, the raw per-run numbers are saved for `node src/bin/report.ts compare`.
 *
 * Each case is run several times after a warm-up and reports the median of the runs,
 * in nanoseconds per admit-and-settle pair. Numbers from a laptop are only comparable
 * with other numbers from the same laptop.
 */
import { writeFileSync } from "node:fs";
import { RateLimiter } from "../../src/gateway/limiter.ts";

const outAt = process.argv.indexOf("--out");
const out = outAt >= 0 ? process.argv[outAt + 1] : undefined;
const saved: Record<string, number[]> = {};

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
  const samples = Array.from({ length: ROUNDS }, run).sort((a, b) => a - b);
  const median = samples[Math.floor(ROUNDS / 2)] as number;
  saved[name] = samples;
  console.log(
    `${name.padEnd(28)} median ${median.toFixed(1)} ns/request   (min ${samples[0]?.toFixed(1)}, max ${samples.at(-1)?.toFixed(1)}, ${ROUNDS} runs of ${OPS})`,
  );
}

console.log(`node ${process.version}`);
measure("1 key", 1);
measure("1,000 keys", 1_000);
measure("100,000 keys", 100_000);
if (out !== undefined)
  writeFileSync(
    out,
    `${JSON.stringify({ node: process.version, unit: "ns per request", cases: saved }, null, 2)}\n`,
  );
