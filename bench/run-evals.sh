#!/usr/bin/env bash
# Public-data evaluations (ADR 0008):
#   1. Semantic cache hit rate vs false-hit rate on a fixed 5,000-pair sample of Quora Question Pairs,
#      embedded locally on CPU with BAAI/bge-small-en-v1.5 (fastembed).
#   2. Personal-data detector precision and recall on a fixed 5,000-row sample of
#      ai4privacy/pii-masking-200k (english_pii_43k.jsonl).
#
# Raw datasets stay in data/raw/ (git-ignored). Only the tables and reproduction metadata are written
# under results/.
#
#   PYTHON=.venv/bin/python bench/run-evals.sh
set -euo pipefail

cd "$(dirname "$0")/.."
PYTHON=${PYTHON:-.venv/bin/python}
MODEL=${EMBED_MODEL:-BAAI/bge-small-en-v1.5}
PORT=${EMBED_PORT:-9100}
PAIRS_COUNT=${QQP_PAIRS:-5000}
PII_COUNT=${PII_SAMPLES:-5000}

[ -x "$PYTHON" ] || { echo "Python environment not found at $PYTHON; see docs/benchmarking.md" >&2; exit 1; }
if curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  echo "something is already listening on port $PORT; stop it first" >&2
  exit 1
fi

"$PYTHON" bench/eval/fetch_qqp.py --pairs "$PAIRS_COUNT" --out data/raw/qqp-pairs.jsonl
"$PYTHON" bench/eval/fetch_pii.py --samples "$PII_COUNT" --out data/raw/ai4privacy-samples.jsonl

STAMP=$(date -u +%Y%m%dT%H%M%SZ)-$$
CACHE_OUT=results/cache-eval/$STAMP-qqp
PII_OUT=results/pii-eval/$STAMP-ai4privacy
mkdir -p "$CACHE_OUT" "$PII_OUT"

EMBED_LOG=$(mktemp)
"$PYTHON" bench/eval/embed_server.py --port "$PORT" --model "$MODEL" >"$EMBED_LOG" 2>&1 &
EMBED_PID=$!
trap 'kill "$EMBED_PID" 2>/dev/null || true; rm -f "$EMBED_LOG"' EXIT

for _ in $(seq 600); do
  curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null && break
  sleep 0.2
done
if ! kill -0 "$EMBED_PID" 2>/dev/null || ! curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  cat "$EMBED_LOG" >&2
  echo "embed_server.py did not become ready" >&2
  exit 1
fi

node src/bin/cache-eval.ts \
  --pairs data/raw/qqp-pairs.jsonl \
  --embeddings-url "http://127.0.0.1:$PORT" \
  --model "$MODEL" | tee "$CACHE_OUT/cache-eval.md"

FAST_VER=$("$PYTHON" -c "import fastembed; print(fastembed.__version__)")
PY_VER=$("$PYTHON" -c "import platform; print(platform.python_version())")
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  import { captureEnv } from "./src/envinfo/capture.ts";
  writeFileSync(process.argv[1], JSON.stringify({
    dataset: "nyu-mll/glue (qqp, validation split)",
    pairs: Number(process.argv[2]),
    seed: 1,
    embeddingModel: process.argv[3],
    fastembedVersion: process.argv[4],
    pythonVersion: process.argv[5],
    env: captureEnv(),
  }, null, 2) + "\n");
' "$CACHE_OUT/source.json" "$PAIRS_COUNT" "$MODEL" "$FAST_VER" "$PY_VER"

node src/bin/pii-eval.ts --samples data/raw/ai4privacy-samples.jsonl | tee "$PII_OUT/pii-eval.md"
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  import { captureEnv } from "./src/envinfo/capture.ts";
  writeFileSync(process.argv[1], JSON.stringify({
    dataset: "ai4privacy/pii-masking-200k (english_pii_43k.jsonl)",
    samples: Number(process.argv[2]),
    seed: 1,
    labelMap: {
      EMAIL: "email",
      PHONENUMBER: "phone",
      CREDITCARDNUMBER: "card",
      SSN: "ssn",
      IPV4: "ip",
      "IP (without colon)": "ip",
    },
    env: captureEnv(),
  }, null, 2) + "\n");
' "$PII_OUT/source.json" "$PII_COUNT"

echo "results written to $CACHE_OUT and $PII_OUT"
