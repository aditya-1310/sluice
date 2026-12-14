#!/usr/bin/env bash
# Cross-check: runs our load generator and autocannon against the same fake
# provider at the same rate and compares the latencies they report. Run it on
# Linux (WSL2) from a clean checkout, after `npm ci`.
#
#   bench/cross-check.sh [scenario.json] [profile.json]
#
# The scenario must be non-streaming: autocannon only times whole replies.
set -euo pipefail

SCENARIO=$(realpath "${1:-$(dirname "$0")/scenarios/aa-nonstream.json}")
cd "$(dirname "$0")/.."
PROFILE=$(realpath "${2:-bench/profiles/steady.json}")
MOCK_URL=http://127.0.0.1:9000
AUTOCANNON=node_modules/.bin/autocannon

[ -x "$AUTOCANNON" ] || { echo "autocannon is not installed here; run npm ci first" >&2; exit 1; }
if curl -fs "$MOCK_URL/healthz" >/dev/null; then
  echo "something is already listening on $MOCK_URL; stop it first" >&2
  exit 1
fi

field() { node -p "JSON.parse(require('fs').readFileSync('$SCENARIO','utf8')).$1 ?? $2"; }
RATE=$(field rate 0)
WARMUP=$(field warmupS 0)
MEASURED=$(node -p "$(field durationS 0) - $WARMUP")
# Enough connections that none has to wait for another's reply, so nothing queues inside the tool.
CONNECTIONS=$(node -p "Math.max(20, Math.ceil($RATE / 2))")

OUT=results/cross-check/$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$SCENARIO" .json)
mkdir -p "$OUT"
cp "$PROFILE" "$OUT/profile.json"
node src/bin/loadgen.ts --scenario "$SCENARIO" --print-body >"$OUT/body.json"

PIN_MOCK=()
PIN_LOAD=()
if command -v taskset >/dev/null && [ "$(nproc)" -ge 6 ]; then
  PIN_MOCK=(taskset -c 2)
  PIN_LOAD=(taskset -c 4)
else
  echo "warning: not pinning to CPUs (needs taskset and at least 6 CPUs)" >&2
fi

"${PIN_MOCK[@]}" node src/bin/mockllm.ts --port 9000 --profile "$PROFILE" >"$OUT/mock.log" 2>&1 &
MOCK=$!
trap 'kill "$MOCK" 2>/dev/null || true' EXIT
for _ in $(seq 50); do
  curl -fs "$MOCK_URL/healthz" >/dev/null && break
  sleep 0.1
done
if ! kill -0 "$MOCK" 2>/dev/null || ! curl -fs "$MOCK_URL/healthz" >/dev/null; then
  echo "the mock did not start; see $OUT/mock.log" >&2
  exit 1
fi

"${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" --out "$OUT/loadgen.json"
sleep 2

# -C: report the latency of each real request. Without it, autocannon fills its
# histogram with made-up samples whenever a rate is set, and its percentiles
# stop being measurements of single requests.
"${PIN_LOAD[@]}" "$AUTOCANNON" --json -C \
  --connections "$CONNECTIONS" --overallRate "$RATE" --duration "$MEASURED" \
  --method POST --headers content-type=application/json --body "$(cat "$OUT/body.json")" \
  "$MOCK_URL/v1/chat/completions" >"$OUT/autocannon.json" 2>"$OUT/autocannon.log"

node src/bin/report.ts crosscheck "$OUT/loadgen.json" "$OUT/autocannon.json" | tee "$OUT/cross-check.md"
echo "results written to $OUT"
