/**
 * Measures how a semantic cache would treat labelled pairs of prompts, at a range of thresholds.
 *
 *   node src/bin/cache-eval.ts --pairs pairs.jsonl --embeddings-url http://127.0.0.1:9000 --model <name>
 *
 * Each line of the pairs file: {"a": "...", "b": "...", "duplicate": true|false}
 * Uses the same embeddings endpoint the gateway would use, so the numbers apply to that setup.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { evaluateThresholds, thresholdTable } from "../report/cache-eval.ts";

const { values } = parseArgs({
  options: {
    pairs: { type: "string" },
    "embeddings-url": { type: "string" },
    model: { type: "string" },
    "api-key-env": { type: "string" },
    thresholds: { type: "string", default: "0.80,0.85,0.88,0.90,0.92,0.94,0.95,0.96,0.97,0.98,0.99" },
  },
});
const pairsFile = values.pairs;
const baseUrl = values["embeddings-url"]?.replace(/\/+$/, "");
if (!pairsFile || !baseUrl || !values.model) {
  console.error(
    "usage: node src/bin/cache-eval.ts --pairs <file.jsonl> --embeddings-url <base url> --model <name>",
  );
  process.exit(2);
}

const pairs = readFileSync(pairsFile, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line, i) => {
    const pair = JSON.parse(line);
    if (typeof pair.a !== "string" || typeof pair.b !== "string" || typeof pair.duplicate !== "boolean") {
      throw new Error(`line ${i + 1}: needs "a", "b" (strings) and "duplicate" (true or false)`);
    }
    return pair as { a: string; b: string; duplicate: boolean };
  });

const key = values["api-key-env"] ? process.env[values["api-key-env"]] : undefined;
const texts = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
const vectors = new Map<string, number[]>();
const BATCH = 64;
for (let i = 0; i < texts.length; i += BATCH) {
  const batch = texts.slice(i, i + BATCH);
  const res = await fetch(`${baseUrl}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: values.model, input: batch }),
  });
  if (!res.ok) throw new Error(`embeddings endpoint answered ${res.status}`);
  const { data } = (await res.json()) as { data: { index: number; embedding: number[] }[] };
  for (const item of data) vectors.set(batch[item.index] as string, item.embedding);
  process.stderr.write(`\rembedded ${Math.min(i + BATCH, texts.length)} of ${texts.length}`);
}
process.stderr.write("\n");

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return dot / Math.sqrt(na * nb);
}

const scored = pairs.map((p) => ({
  similarity: cosine(vectors.get(p.a) as number[], vectors.get(p.b) as number[]),
  duplicate: p.duplicate,
}));
const thresholds = values.thresholds.split(",").map(Number);
console.log(
  thresholdTable(
    evaluateThresholds(scored, thresholds),
    pairs.length,
    pairs.filter((p) => p.duplicate).length,
  ),
);
