#!/usr/bin/env bash
# Resilience under failure: the same scenario through the gateway with different
# resilience settings, against a misbehaving primary provider and a healthy backup.
# Run it on Linux (WSL2) from a clean checkout.
#
#   bench/run-chaos.sh [scenario.json]
#
# Two situations:
#   flaky primary: 10% errors, 5% rate limits, 5% three-second stalls, 2% streams that hang.
#   dead primary:  every request stalls for 20 s before answering.
set -euo pipefail

SCENARIO=$(realpath "${1:-$(dirname "$0")/scenarios/chaos-stream.json}")
cd "$(dirname "$0")/.."
LABEL=${LABEL:-m2}
PRIMARY=http://127.0.0.1:9000
BACKUP=http://127.0.0.1:9001
GATEWAY=http://127.0.0.1:8080

for url in "$PRIMARY" "$BACKUP" "$GATEWAY"; do
  if curl -fs "$url/healthz" >/dev/null; then
    echo "something is already listening on $url; stop it first" >&2
    exit 1
  fi
done

OUT=results/$LABEL/$(date -u +%Y%m%dT%H%M%SZ)-$$-chaos
mkdir -p "$OUT"
cp bench/profiles/flaky.json bench/profiles/slow-dead.json bench/profiles/backup.json "$OUT/"

# One throwaway client key, never written to disk and never on a command line.
KEYGEN=$(node src/bin/keygen.ts --id bench --json)
BENCH_KEY=$(printf '%s' "$KEYGEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).key))')
KEY_ENTRY=$(printf '%s' "$KEYGEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s).entry)))')
unset KEYGEN

PIN_MOCK=()
PIN_BACKUP=()
PIN_LOAD=()
PIN_GATEWAY=()
if command -v taskset >/dev/null && [ "$(nproc)" -ge 10 ]; then
  PIN_MOCK=(taskset -c 2)
  PIN_BACKUP=(taskset -c 8)
  PIN_LOAD=(taskset -c 4)
  PIN_GATEWAY=(taskset -c 6)
else
  echo "warning: not pinning to CPUs (needs taskset and at least 10 CPUs)" >&2
fi

wait_healthy() {
  for _ in $(seq 50); do
    curl -fs "$1/healthz" >/dev/null && return 0
    sleep 0.1
  done
  echo "$1 did not start" >&2
  exit 1
}

# write_config <file> <resilience JSON> <true to add the backup>
write_config() {
  node -e '
    const [entry, resilience, withBackup, primary, backup] = process.argv.slice(1);
    const targets = [{ name: "primary", baseUrl: primary, apiKeyEnv: null }];
    if (withBackup === "true") targets.push({ name: "backup", baseUrl: backup, apiKeyEnv: null });
    process.stdout.write(JSON.stringify({
      listen: { host: "127.0.0.1", port: 8080 },
      upstreams: { openai: targets },
      keys: [JSON.parse(entry)],
      resilience: JSON.parse(resilience),
    }, null, 2) + "\n");' "$KEY_ENTRY" "$2" "$3" "$PRIMARY" "$BACKUP" >"$1"
}

ledger_requests() { curl -fs "$1/_mock/ledger" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).totals.requests)))'; }

# run_setting <situation> <name> <label> <resilience JSON> <with backup>
ROWS=()
run_setting() {
  local situation=$1 name=$2 label=$3
  write_config "$OUT/$situation-$name.config.json" "$4" "$5"
  curl -fs -X POST "$PRIMARY/_mock/reset" >/dev/null
  curl -fs -X POST "$BACKUP/_mock/reset" >/dev/null
  "${PIN_GATEWAY[@]}" node src/bin/sluice.ts --config "$OUT/$situation-$name.config.json" \
    >"$OUT/$situation-$name.access.log" 2>"$OUT/$situation-$name.gateway.log" &
  GATEWAY_PID=$!
  wait_healthy "$GATEWAY"
  SLUICE_BENCH_KEY=$BENCH_KEY "${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" \
    --url "$GATEWAY/v1/chat/completions" --bearer-env SLUICE_BENCH_KEY --out "$OUT/$situation-$name.json"
  local provider_requests=$(($(ledger_requests "$PRIMARY") + $(ledger_requests "$BACKUP")))
  kill "$GATEWAY_PID"
  wait "$GATEWAY_PID" 2>/dev/null || true
  GATEWAY_PID=
  ROWS+=("$label" "$OUT/$situation-$name.json" "$provider_requests")
  sleep 2
}

start_mocks() {
  "${PIN_MOCK[@]}" node src/bin/mockllm.ts --port 9000 --profile "$1" >"$OUT/primary-$(basename "$1" .json).log" 2>&1 &
  PRIMARY_PID=$!
  "${PIN_BACKUP[@]}" node src/bin/mockllm.ts --port 9001 --profile bench/profiles/backup.json >"$OUT/backup.log" 2>&1 &
  BACKUP_PID=$!

  wait_healthy "$PRIMARY"
  wait_healthy "$BACKUP"
}
stop_mocks() {
  kill "$PRIMARY_PID" "$BACKUP_PID" 2>/dev/null || true
  wait "$PRIMARY_PID" "$BACKUP_PID" 2>/dev/null || true
}

# Whatever happens, leave no mock or gateway running.
PRIMARY_PID=
BACKUP_PID=
GATEWAY_PID=
trap 'kill $PRIMARY_PID $BACKUP_PID $GATEWAY_PID 2>/dev/null || true' EXIT

TIMEOUTS='"firstByteTimeoutMs": 1000, "idleTimeoutMs": 1000'

start_mocks bench/profiles/flaky.json
run_setting flaky off "no retries (v0 behaviour)" '{ "maxAttempts": 1, "breakerFailureThreshold": 0 }' false
run_setting flaky retry "retries, primary only" "{ $TIMEOUTS }" false
run_setting flaky fallback "retries + backup provider" "{ $TIMEOUTS }" true
node src/bin/report.ts chaos "Flaky primary" "${ROWS[@]}" | tee "$OUT/flaky.md"
stop_mocks

ROWS=()
start_mocks bench/profiles/slow-dead.json
run_setting dead no-breaker "backup, no circuit breaker" "{ $TIMEOUTS, \"breakerFailureThreshold\": 0 }" true
run_setting dead breaker "backup + circuit breaker" "{ $TIMEOUTS }" true
node src/bin/report.ts chaos "Dead primary" "${ROWS[@]}" | tee "$OUT/dead.md"
stop_mocks

echo "results written to $OUT"
