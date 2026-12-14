#!/usr/bin/env bash
# Noise floor: runs one scenario several times against the mock alone, with
# nothing in between, and reports how much each metric moves between
# identical runs. Run it on Linux (WSL2) from a clean checkout.
#
#   bench/run-aa.sh bench/scenarios/aa-stream.json [runs] [profile.json]
set -euo pipefail
cd "$(dirname "$0")/.."

SCENARIO=${1:?usage: bench/run-aa.sh <scenario.json> [runs] [profile.json]}
RUNS=${2:-5}
PROFILE=${3:-bench/profiles/steady.json}
OUT=results/noise-floor/$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$SCENARIO" .json)
mkdir -p "$OUT"
cp "$PROFILE" "$OUT/profile.json"

# Keep the mock and the load generator on different physical cores so they
# do not steal time from each other.
pin() {
  local cpu=$1
  shift
  if command -v taskset >/dev/null; then taskset -c "$cpu" "$@"; else "$@"; fi
}

pin 2 node src/bin/mockllm.ts --port 9000 --profile "$PROFILE" >"$OUT/mock.log" &
MOCK=$!
trap 'kill "$MOCK" 2>/dev/null || true' EXIT
for _ in $(seq 50); do
  curl -fs http://127.0.0.1:9000/healthz >/dev/null && break
  sleep 0.1
done

for i in $(seq "$RUNS"); do
  pin 4 node src/bin/loadgen.ts --scenario "$SCENARIO" --out "$OUT/run-$i.json"
  sleep 2
done

node src/bin/report.ts noise "$OUT"/run-*.json | tee "$OUT/noise-floor.md"
echo "results written to $OUT"
