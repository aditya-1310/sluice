#!/usr/bin/env bash
# External comparison (ADR 0008): measures sluice and Bifrost (Go) in the same session, on the same
# streamed and non-streamed scenarios, against the same fake provider and CPU pinning.
#
#   BIFROST_BIN=/path/to/bifrost-http bench/run-compare.sh [pairs]
set -euo pipefail

PAIRS=${1:-5}
: "${BIFROST_BIN:?set BIFROST_BIN to the path of the bifrost-http binary}"
cd "$(dirname "$0")/.."

for scenario in bench/scenarios/compare-stream.json bench/scenarios/compare-nonstream.json; do
  LABEL=m7-sluice GATEWAY=sluice bench/run-paired.sh "$scenario" "$PAIRS"
  LABEL=m7-bifrost GATEWAY=bifrost BIFROST_BIN="$BIFROST_BIN" bench/run-paired.sh "$scenario" "$PAIRS"
done
