/**
 * Precision and recall of the personal-data detectors on labelled samples.
 *
 *   node src/bin/pii-eval.ts --samples bench/data/pii-samples.jsonl [--kinds email,phone,card,ssn,ip]
 *
 * Each line: {"text": "...", "entities": [{"kind": "email", "value": "..."}]}
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PII_KINDS, type PiiKind } from "../gateway/pii.ts";
import { evaluatePii, type PiiSample, piiTable } from "../report/pii-eval.ts";

const { values } = parseArgs({
  options: {
    samples: { type: "string" },
    kinds: { type: "string", default: PII_KINDS.join(",") },
  },
});
if (!values.samples) {
  console.error("usage: node src/bin/pii-eval.ts --samples <file.jsonl> [--kinds email,phone,...]");
  process.exit(2);
}
const kinds = values.kinds.split(",").map((k) => k.trim()) as PiiKind[];
for (const kind of kinds) {
  if (!(PII_KINDS as readonly string[]).includes(kind)) {
    console.error(`unknown kind "${kind}"; known: ${PII_KINDS.join(", ")}`);
    process.exit(2);
  }
}
const samples = readFileSync(values.samples, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line, i) => {
    const sample = JSON.parse(line) as PiiSample;
    if (typeof sample.text !== "string" || !Array.isArray(sample.entities)) {
      throw new Error(`line ${i + 1}: needs "text" and "entities"`);
    }
    return sample;
  });
console.log(piiTable(evaluatePii(samples, kinds), samples.length));
