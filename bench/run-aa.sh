#!/usr/bin/env bash
# Noise floor: runs one scenario several times against the mock alone, with
# nothing in between, and reports how much each metric moves between
# identical runs. Run it on Linux (WSL2) from a clean checkout.
#
#   bench/run-aa.sh bench/scenarios/aa-stream.json [runs] [profile.json]
set -euo pipefail

SCENARIO=$(realpath "${1:?usage: bench/run-aa.sh <scenario.json> [runs] [profile.json]}")
RUNS=${2:-5}
cd "$(dirname "$0")/.."
PROFILE=$(realpath "${3:-bench/profiles/steady.json}")
MOCK_URL=http://127.0.0.1:9000

if curl -fs "$MOCK_URL/healthz" >/dev/null; then
  echo "something is already listening on $MOCK_URL; stop it first" >&2
  exit 1
fi

OUT=results/noise-floor/$(date -u +%Y%m%dT%H%M%SZ)-$$-$(basename "$SCENARIO" .json)
mkdir -p "$OUT"
cp "$PROFILE" "$OUT/profile.json"

# Keep the mock and the load generator on different physical cores so they do
# not steal time from each other. Without taskset, or on a small machine, run unpinned.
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

for i in $(seq "$RUNS"); do
  # Each run starts from an empty provider ledger and a quiet mock.
  curl -fs -X POST "$MOCK_URL/_mock/reset" >/dev/null
  "${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" --out "$OUT/run-$i.json"
  curl -fs "$MOCK_URL/_mock/ledger" >"$OUT/ledger-$i.json"
  sleep 2
done

node src/bin/report.ts noise "$OUT"/run-*.json | tee "$OUT/noise-floor.md"
echo "results written to $OUT"
