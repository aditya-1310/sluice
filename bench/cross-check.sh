#!/usr/bin/env bash
# Cross-check: does our load generator time a request the same way an
# established tool (autocannon) does? Run it on Linux (WSL2) from a clean
# checkout, after `npm ci`.
#
#   bench/cross-check.sh [scenario.json] [profile.json]
#
# Both tools send one request at a time to the same fake provider, so the only
# thing being compared is how each one measures time. They are deliberately
# NOT compared under load: with a rate set, autocannon sends its requests in
# bursts (all connections fire together), while our generator spaces them
# evenly. Bursts queue up at the target, so the two would be measuring
# different situations. See docs/adr/0002-cross-check-method.md.
#
# Use a profile with fixed timing and no faults (the default). autocannon sends no
# request id, so with a varied profile the two tools would be given different replies.
set -euo pipefail

SCENARIO=$(realpath "${1:-$(dirname "$0")/scenarios/cross-check.json}")
cd "$(dirname "$0")/.."
PROFILE=$(realpath "${2:-bench/profiles/steady.json}")
MOCK_URL=http://127.0.0.1:9000
AUTOCANNON=node_modules/.bin/autocannon

[ -x "$AUTOCANNON" ] || { echo "autocannon is not installed here; run npm ci first" >&2; exit 1; }
if curl -fs "$MOCK_URL/healthz" >/dev/null; then
  echo "something is already listening on $MOCK_URL; stop it first" >&2
  exit 1
fi

field() { node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).$1 ?? $2" "$SCENARIO"; }
WARMUP=$(field warmupS 0)
MEASURED=$(node -p "$(field durationS 0) - $WARMUP")

OUT=results/cross-check/$(date -u +%Y%m%dT%H%M%SZ)-$$-$(basename "$SCENARIO" .json)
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

# Ours: a low, even rate, so that one reply is finished before the next request goes out.
"${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" --out "$OUT/loadgen.json"
sleep 2

# Theirs: one connection, each request sent when the previous reply has arrived.
# With a warm-up autocannon prints two JSON documents; the last one is the measured run.
"${PIN_LOAD[@]}" "$AUTOCANNON" --json --connections 1 --duration "$MEASURED" \
  --warmup [ --connections 1 --duration "$WARMUP" ] \
  --method POST --headers content-type=application/json --body "$(cat "$OUT/body.json")" \
  "$MOCK_URL/v1/chat/completions" 2>"$OUT/autocannon.log" | tail -n 1 >"$OUT/autocannon.json"

node src/bin/report.ts crosscheck "$OUT/loadgen.json" "$OUT/autocannon.json" | tee "$OUT/cross-check.md"
echo "results written to $OUT"
