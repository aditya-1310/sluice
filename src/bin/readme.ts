/**
 * Regenerates the results section of README.md from the committed files in results/.
 *
 *   node src/bin/readme.ts          rewrite README.md
 *   node src/bin/readme.ts --check  exit 1 if README.md is out of date (used in CI)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ResultSection, replaceBlock, resultsBlock } from "../report/readme.ts";

const root = join(import.meta.dirname, "..", "..");
const SECTIONS: ResultSection[] = [
  {
    title: "Noise floor: the same setup measured against itself",
    intro:
      "Five identical runs straight at the fake provider. The spread is the largest difference between them; a later difference smaller than this is not a finding.",
    label: "noise-floor",
    suffix: "-aa-stream",
    file: "noise-floor.md",
  },
  {
    title: "Noise floor without streaming",
    intro: "The same, for whole (non-streamed) replies.",
    label: "noise-floor",
    suffix: "-aa-nonstream",
    file: "noise-floor.md",
  },
  {
    title: "Cross-check of the load generator against autocannon",
    intro:
      "Both tools time the same requests one at a time ([ADR 0002](docs/adr/0002-cross-check-method.md)).",
    label: "cross-check",
    suffix: "-cross-check",
    file: "cross-check.md",
  },
  {
    title: "Gateway overhead, streamed replies",
    intro:
      "Five pairs: the scenario sent straight to the fake provider, then through the gateway. The added milliseconds are the difference within each pair. TTFT is the time to the first token.",
    label: "m5",
    suffix: "-aa-stream",
    file: "overhead.md",
  },
  {
    title: "Gateway overhead, whole replies",
    intro: "The same, without streaming.",
    label: "m5",
    suffix: "-aa-nonstream",
    file: "overhead.md",
  },
  {
    title: "Overhead of the first version (v0), streamed",
    intro: "The honest first version, a plain pass-through, for reference.",
    label: "v0",
    suffix: "-aa-stream",
    file: "overhead.md",
  },
  {
    title: "Compared with Bifrost (Go): sluice, streamed",
    intro:
      "sluice and Bifrost measured in the same session with the same scenario, fake provider and CPU pinning ([ADR 0008](docs/adr/0008-comparison-and-eval.md)). sluice runs with virtual-key auth and its access log enabled; Bifrost runs with logging, stores and inference auth disabled, the closest it comes to a pass-through. Both configs are saved in their run folders.",
    label: "m7-sluice",
    suffix: "-compare-stream",
    file: "overhead.md",
  },
  {
    title: "Compared with Bifrost (Go): Bifrost, streamed",
    intro: "Bifrost on the same scenario.",
    label: "m7-bifrost",
    suffix: "-compare-stream",
    file: "overhead.md",
  },
  {
    title: "Compared with Bifrost (Go): sluice, whole replies",
    intro: "Without streaming.",
    label: "m7-sluice",
    suffix: "-compare-nonstream",
    file: "overhead.md",
  },
  {
    title: "Compared with Bifrost (Go): Bifrost, whole replies",
    intro: "Without streaming.",
    label: "m7-bifrost",
    suffix: "-compare-nonstream",
    file: "overhead.md",
  },
  {
    title: "Failing provider: retries and fallback",
    intro:
      "A primary that errors, rate-limits, stalls and breaks streams at random, and a healthy backup. The last column is the extra load the settings put on providers.",
    label: "m2",
    suffix: "-chaos",
    file: "flaky.md",
  },
  {
    title: "Dead provider: the circuit breaker",
    intro: "Every request to the primary stalls for 20 s.",
    label: "m2",
    suffix: "-chaos",
    file: "dead.md",
  },
  {
    title: "Exact cache on repeated traffic",
    intro: "Prompts drawn from a pool of 2,000, so a known share repeats; with and without the exact cache.",
    label: "m4",
    suffix: "-cache",
    file: "cache.md",
  },
  {
    title: "Semantic cache: hit rate against wrong answers",
    intro:
      "Labelled question pairs (Quora Question Pairs, a fixed sample) through a local embedding model. A false hit is a pair served from the cache that was really two different questions. Any semantic-cache saving must be read with the false-hit rate at its threshold.",
    label: "cache-eval",
    suffix: "-qqp",
    file: "cache-eval.md",
  },
  {
    title: "Personal-data detection on a public labelled set",
    intro:
      "Precision and recall per kind on a fixed sample of English texts from ai4privacy/pii-masking-200k ([ADR 0008](docs/adr/0008-comparison-and-eval.md)). The dataset holds synthetic card numbers that often fail the Luhn check, non-US social numbers, and unlabelled numeric classes (IMEIs, account numbers, IBANs) left in the text so false triggers count against precision.",
    label: "pii-eval",
    suffix: "-ai4privacy",
    file: "pii-eval.md",
  },
  {
    title: "Rate limiter, time per request",
    intro: "Micro-benchmark, one thread ([EXP-01](docs/experiments/EXP-01-limiter-clock.md)).",
    label: "micro/m6",
    suffix: "",
    file: "limiter.txt",
  },
  {
    title: "Masking, time per call",
    intro: "Micro-benchmark, one thread.",
    label: "micro/m5",
    suffix: "",
    file: "pii.txt",
  },
];

const path = join(root, "README.md");
const current = readFileSync(path, "utf8");
const updated = replaceBlock(current, resultsBlock(join(root, "results"), SECTIONS));
if (process.argv.includes("--check")) {
  if (updated !== current) {
    console.error("README.md is out of date; run node src/bin/readme.ts");
    process.exit(1);
  }
  process.exit(0);
}
writeFileSync(path, updated);
