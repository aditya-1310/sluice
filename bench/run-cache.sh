#!/usr/bin/env bash
# Exact-cache replay: the same traffic through the gateway with and without the exact cache.
# The scenario draws each prompt from a fixed pool (distinctPrompts), so a known share repeats.
# Run it on Linux (WSL2) from a clean checkout.
#
#   bench/run-cache.sh [scenario.json]
#
# Semantic-cache savings are deliberately not measured here: they only mean something next to a
# false-hit rate, which comes from src/bin/cache-eval.ts on labelled pairs (docs/benchmarking.md).
set -euo pipefail

SCENARIO=$(realpath "${1:-$(dirname "$0")/scenarios/cache-replay.json}")
cd "$(dirname "$0")/.."
LABEL=${LABEL:-m4}
MOCK=http://127.0.0.1:9000
GATEWAY=http://127.0.0.1:8080

for url in "$MOCK" "$GATEWAY"; do
  if curl -fs "$url/healthz" >/dev/null; then
    echo "something is already listening on $url; stop it first" >&2
    exit 1
  fi
done

OUT=results/$LABEL/$(date -u +%Y%m%dT%H%M%SZ)-$$-cache
mkdir -p "$OUT"
cp bench/profiles/steady.json "$OUT/profile.json"

KEYGEN=$(node src/bin/keygen.ts --id bench --json)
BENCH_KEY=$(printf '%s' "$KEYGEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).key))')
KEY_ENTRY=$(printf '%s' "$KEYGEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s).entry)))')
unset KEYGEN

PIN_MOCK=()
PIN_LOAD=()
PIN_GATEWAY=()
if command -v taskset >/dev/null && [ "$(nproc)" -ge 8 ]; then
  PIN_MOCK=(taskset -c 2)
  PIN_LOAD=(taskset -c 4)
  PIN_GATEWAY=(taskset -c 6)
else
  echo "warning: not pinning to CPUs (needs taskset and at least 8 CPUs)" >&2
fi

MOCK_PID=
GATEWAY_PID=
trap 'kill $MOCK_PID $GATEWAY_PID 2>/dev/null || true' EXIT

wait_healthy() {
  for _ in $(seq 50); do
    curl -fs "$1/healthz" >/dev/null && return 0
    sleep 0.1
  done
  echo "$1 did not start" >&2
  exit 1
}

"${PIN_MOCK[@]}" node src/bin/mockllm.ts --port 9000 --profile bench/profiles/steady.json >"$OUT/mock.log" 2>&1 &
MOCK_PID=$!
wait_healthy "$MOCK"

ROWS=()
# run_setting <name> <label> <cache JSON>
run_setting() {
  node -e '
    const [entry, cache, mock, ledger] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      listen: { host: "127.0.0.1", port: 8080 },
      upstreams: { openai: { name: "mock", baseUrl: mock, apiKeyEnv: null } },
      keys: [JSON.parse(entry)],
      cache: JSON.parse(cache),
      ledgerPath: ledger,
      prices: { "mock-model": { input: 2.5, output: 10 } },
    }, null, 2) + "\n");' "$KEY_ENTRY" "$3" "$MOCK" "$OUT/$1.ledger.jsonl" >"$OUT/$1.config.json"
  curl -fs -X POST "$MOCK/_mock/reset" >/dev/null
  "${PIN_GATEWAY[@]}" node src/bin/sluice.ts --config "$OUT/$1.config.json" >"$OUT/$1.access.log" 2>"$OUT/$1.gateway.log" &
  GATEWAY_PID=$!
  wait_healthy "$GATEWAY"
  SLUICE_BENCH_KEY=$BENCH_KEY "${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" \
    --url "$GATEWAY/v1/chat/completions" --bearer-env SLUICE_BENCH_KEY --out "$OUT/$1.json"
  local provider_requests
  provider_requests=$(curl -fs "$MOCK/_mock/ledger" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).totals.requests)))')
  kill "$GATEWAY_PID"
  wait "$GATEWAY_PID" 2>/dev/null || true
  GATEWAY_PID=
  ROWS+=("$2" "$OUT/$1.json" "$provider_requests")
  sleep 2
}

run_setting no-cache "no cache" '{}'
run_setting exact "exact cache" '{ "exact": true }'

node src/bin/report.ts chaos "Exact cache" "${ROWS[@]}" | tee "$OUT/cache.md"
echo | tee -a "$OUT/cache.md"
node src/bin/report.ts usage "$OUT/exact.ledger.jsonl" "$OUT/exact.config.json" | tee -a "$OUT/cache.md"
echo "results written to $OUT"
