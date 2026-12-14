#!/usr/bin/env bash
# Gateway overhead: runs the same scenario straight at the fake provider and
# through the gateway, several times, and reports the difference within each
# pair. Run it on Linux (WSL2) from a clean checkout.
#
#   bench/run-paired.sh <scenario.json> [pairs] [profile.json]
#
# LABEL names the result folder (default v0): results/<LABEL>/<time>-<scenario>/
# GATEWAY=bifrost measures Bifrost (a gateway written in Go) instead of sluice, for comparison:
# BIFROST_BIN must point at its binary, and the scenario's model must be "openai/<model>", which is how
# Bifrost names a model of its OpenAI provider (bench/scenarios/compare-*.json).
set -euo pipefail

SCENARIO=$(realpath "${1:?usage: bench/run-paired.sh <scenario.json> [pairs] [profile.json]}")
PAIRS=${2:-5}
cd "$(dirname "$0")/.."
PROFILE=$(realpath "${3:-bench/profiles/steady.json}")
LABEL=${LABEL:-v0}
GATEWAY_KIND=${GATEWAY:-sluice}
MOCK_URL=http://127.0.0.1:9000
GATEWAY_URL=http://127.0.0.1:8080
ENDPOINT=/v1/chat/completions
GATEWAY_HEALTH=$GATEWAY_URL/healthz
case "$GATEWAY_KIND" in
  sluice) ;;
  bifrost)
    [ -x "${BIFROST_BIN:-}" ] || { echo "GATEWAY=bifrost needs BIFROST_BIN, the path of the Bifrost binary" >&2; exit 1; }
    GATEWAY_HEALTH=$GATEWAY_URL/health
    ;;
  *) echo "GATEWAY must be sluice or bifrost" >&2; exit 1 ;;
esac

for url in "$MOCK_URL/healthz" "$GATEWAY_URL/healthz" "$GATEWAY_URL/health"; do
  if curl -fs "$url" >/dev/null; then
    echo "something is already listening at $url; stop it first" >&2
    exit 1
  fi
done

OUT=results/$LABEL/$(date -u +%Y%m%dT%H%M%SZ)-$$-$(basename "$SCENARIO" .json)
mkdir -p "$OUT"
cp "$PROFILE" "$OUT/profile.json"

BENCH_KEY=""
if [ "$GATEWAY_KIND" = bifrost ]; then
  # Bifrost with its request logging, stores and inference auth off, the closest it comes to a plain
  # pass-through; the provider key is a dummy, since the fake provider checks none. Published with the results.
  mkdir -p "$OUT/bifrost"
  cat >"$OUT/bifrost/config.json" <<EOF
{
  "\$schema": "https://www.getbifrost.ai/schema",
  "client": {
    "enable_logging": false,
    "drop_excess_requests": false,
    "enforce_auth_on_inference": false
  },
  "config_store": { "enabled": false },
  "logs_store": { "enabled": false },
  "providers": {
    "openai": {
      "keys": [{ "name": "mock", "value": "mock-key", "models": ["*"], "weight": 1.0 }],
      "network_config": { "base_url": "$MOCK_URL" }
    }
  }
}
EOF
  printf 'binary: bifrost-http (%s)\nsha256: %s\n' \
    "${BIFROST_VERSION:-transports/v2.9.1}" \
    "$(sha256sum "$BIFROST_BIN" | awk '{print $1}')" >"$OUT/bifrost/version.txt"
else
  # A throwaway client key for this run. The config gets its hash; the key itself
  # stays in a shell variable. It travels between processes only on stdin or in the
  # load generator's environment, never as a command-line argument, so it does not
  # show up in process listings, and it is never written to disk.
  KEYGEN=$(node src/bin/keygen.ts --id bench --json)
  BENCH_KEY=$(printf '%s' "$KEYGEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).key))')
  printf '%s' "$KEYGEN" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const entry = JSON.parse(s).entry;
      process.stdout.write(JSON.stringify({
        listen: { host: "127.0.0.1", port: 8080 },
        upstreams: { openai: { baseUrl: process.argv[1], apiKeyEnv: null } },
        keys: [entry],
      }, null, 2) + "\n");
    });' "$MOCK_URL" >"$OUT/gateway-config.json"
  unset KEYGEN
fi

# Three processes, three physical cores, so none steals time from another.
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

"${PIN_MOCK[@]}" node src/bin/mockllm.ts --port 9000 --profile "$PROFILE" >"$OUT/mock.log" 2>&1 &
MOCK=$!
# The gateway's access log goes to a file, as it would in a real deployment.
if [ "$GATEWAY_KIND" = bifrost ]; then
  "${PIN_GATEWAY[@]}" "$BIFROST_BIN" -app-dir "$OUT/bifrost" -host 127.0.0.1 -port 8080 -log-level warn >"$OUT/gateway.log" 2>&1 &
else
  "${PIN_GATEWAY[@]}" node src/bin/sluice.ts --config "$OUT/gateway-config.json" >"$OUT/gateway-access.log" 2>"$OUT/gateway.log" &
fi
GATEWAY=$!
cleanup() {
  kill "$MOCK" "$GATEWAY" 2>/dev/null || true
  wait "$MOCK" "$GATEWAY" 2>/dev/null || true
}
trap cleanup EXIT

# Bifrost prepares its stores on first start, so it gets longer than sluice.
for _ in $(seq 300); do
  curl -fs "$MOCK_URL/healthz" >/dev/null && curl -fs "$GATEWAY_HEALTH" >/dev/null && break
  sleep 0.1
done
if ! kill -0 "$MOCK" 2>/dev/null || ! kill -0 "$GATEWAY" 2>/dev/null ||
  ! curl -fs "$MOCK_URL/healthz" >/dev/null || ! curl -fs "$GATEWAY_HEALTH" >/dev/null; then
  echo "the mock or the gateway did not start; see $OUT/mock.log and $OUT/gateway.log" >&2
  exit 1
fi

run_direct() {
  curl -fs -X POST "$MOCK_URL/_mock/reset" >/dev/null
  "${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" --url "$MOCK_URL$ENDPOINT" --out "$OUT/direct-$1.json"
  curl -fs "$MOCK_URL/_mock/ledger" >"$OUT/ledger-direct-$1.json"
  sleep 2
}
run_gateway() {
  curl -fs -X POST "$MOCK_URL/_mock/reset" >/dev/null
  # Bifrost runs without client keys here, so it is sent none.
  local auth=()
  [ "$GATEWAY_KIND" = sluice ] && auth=(--bearer-env SLUICE_BENCH_KEY)
  # The key is exported to the load generator alone, not to the mock or the gateway.
  SLUICE_BENCH_KEY=$BENCH_KEY "${PIN_LOAD[@]}" node src/bin/loadgen.ts --scenario "$SCENARIO" \
    --url "$GATEWAY_URL$ENDPOINT" "${auth[@]}" --out "$OUT/gateway-$1.json"
  curl -fs "$MOCK_URL/_mock/ledger" >"$OUT/ledger-gateway-$1.json"
  sleep 2
}

PAIRED=()
for i in $(seq "$PAIRS"); do
  # Alternate which side goes first, so slow drift over the session does not favour either.
  if [ $((i % 2)) -eq 1 ]; then
    run_direct "$i"
    run_gateway "$i"
  else
    run_gateway "$i"
    run_direct "$i"
  fi
  PAIRED+=("$OUT/direct-$i.json" "$OUT/gateway-$i.json")
done

# The fake provider must have served exactly the same work on both sides of every pair.
for i in $(seq "$PAIRS"); do
  if ! cmp -s "$OUT/ledger-direct-$i.json" "$OUT/ledger-gateway-$i.json"; then
    echo "pair $i: the provider's ledger differs between the direct and the gateway run" >&2
    exit 1
  fi
done

node src/bin/report.ts overhead "${PAIRED[@]}" | tee "$OUT/overhead.md"
# Drop runtime database files Bifrost creates inside its app directory; keep config.json and version.txt.
if [ "$GATEWAY_KIND" = bifrost ]; then
  kill "$GATEWAY" 2>/dev/null || true
  wait "$GATEWAY" 2>/dev/null || true
  rm -f "$OUT/bifrost/"*.db "$OUT/bifrost/"*.db-*
fi
echo "results written to $OUT"
