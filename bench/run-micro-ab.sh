#!/usr/bin/env bash
# Before/after micro-benchmark for one experiment. Checks out both commits side by side and runs the
# benchmark from each in turn, alternating, so that drift in the machine (heat, other load) affects both
# sides alike. Run it on Linux (WSL2) with nothing else running.
#
#   bench/run-micro-ab.sh <base-commit> <experiment-commit> <benchmark name> <out-dir> [processes per side]
#
# Example: bench/run-micro-ab.sh m6-base exp-01-limiter-clock limiter results/exp-01
set -euo pipefail

BASE=${1:?usage: bench/run-micro-ab.sh <base> <experiment> <benchmark> <out-dir> [processes]}
EXP=${2:?missing experiment commit}
NAME=${3:?missing benchmark name, for example limiter}
OUT=${4:?missing output folder}
PROCESSES=${5:-5}
cd "$(dirname "$0")/.."
mkdir -p "$OUT"
OUT=$(realpath "$OUT")

WORK=$(mktemp -d)
cleanup() {
  git worktree remove --force "$WORK/before" 2>/dev/null || true
  git worktree remove --force "$WORK/after" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT
git worktree add --detach -q "$WORK/before" "$BASE"
git worktree add --detach -q "$WORK/after" "$EXP"
for side in before after; do
  [ -f "$WORK/$side/bench/micro/$NAME.ts" ] || { echo "no bench/micro/$NAME.ts at $side" >&2; exit 1; }
  grep -q 'from "./samples.ts"' "$WORK/$side/bench/micro/$NAME.ts" ||
    { echo "$side commit's $NAME.ts cannot write sample files; use a base from M6 on" >&2; exit 1; }
  # Both sides write their samples with this checkout's samples.ts, so every file records runsPerProcess and
  # is tested per process. Only the harness is swapped, not the code under test, so git is told to ignore it
  # and the commit is not marked dirty.
  cp bench/micro/samples.ts "$WORK/$side/bench/micro/samples.ts"
  git -C "$WORK/$side" update-index --skip-worktree bench/micro/samples.ts
done
rm -f "$OUT/before.json" "$OUT/after.json" "$OUT/before.txt" "$OUT/after.txt"

PIN=()
if command -v taskset >/dev/null && [ "$(nproc)" -ge 6 ]; then PIN=(taskset -c 4); fi

for i in $(seq "$PROCESSES"); do
  for side in before after; do
    echo "== $side, process $i of $PROCESSES"
    (cd "$WORK/$side" && "${PIN[@]}" node "bench/micro/$NAME.ts" --out "$OUT/$side.json" --append) \
      | tee -a "$OUT/$side.txt"
  done
done

node src/bin/report.ts compare "$OUT/before.json" "$OUT/after.json" | tee "$OUT/compare.md"
echo "results written to $OUT"
