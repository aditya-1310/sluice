/**
 * Micro-benchmark: one semantic-cache search, a brute-force scan over every stored vector.
 * Run with: node bench/micro/vector.ts [--out samples.json [--append]]
 *
 * With --out, the raw per-run numbers are saved for `node src/bin/report.ts compare` (see samples.ts).
 *
 * The vectors are random, with 384 dimensions (the size of small local embedding models), and the
 * threshold is high enough that almost nothing matches, as on a cache miss: every vector is scanned.
 */
import { VectorIndex } from "../../src/gateway/cache.ts";
import { mulberry32 } from "../../src/stats/rng.ts";
import { sampleOutput } from "./samples.ts";

const output = sampleOutput("us per search");
const ROUNDS = 7;
const DIMENSIONS = 384;
const next = mulberry32(7);
const randomVector = () => Array.from({ length: DIMENSIONS }, () => next() - 0.5);

function measure(name: string, count: number, searches: number) {
  const index = new VectorIndex(count);
  for (let i = 0; i < count; i++) index.add(randomVector(), `key-${i}`);
  const queries = Array.from({ length: 16 }, randomVector);
  let found = 0;
  const run = () => {
    const startedAt = process.hrtime.bigint();
    for (let i = 0; i < searches; i++) {
      if (index.search(queries[i % queries.length] as number[], 0.95) !== undefined) found++;
    }
    return Number(process.hrtime.bigint() - startedAt) / searches / 1000;
  };
  run(); // warm-up, lets the JIT compile the hot path
  const runs = Array.from({ length: ROUNDS }, run);
  output.record(name, runs);
  const sorted = [...runs].sort((a, b) => a - b);
  console.log(
    `${name.padEnd(20)} median ${(sorted[Math.floor(ROUNDS / 2)] as number).toFixed(1).padStart(8)} us/search   (min ${sorted[0]?.toFixed(1)}, max ${sorted.at(-1)?.toFixed(1)}, ${ROUNDS} runs of ${searches}${found > 0 ? `, ${found} matches` : ""})`,
  );
}

console.log(`node ${process.version}, ${DIMENSIONS} dimensions`);
measure("1,000 vectors", 1_000, 2_000);
measure("10,000 vectors", 10_000, 200);
measure("50,000 vectors", 50_000, 40);
output.save();
