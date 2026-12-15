# Experiments

Every change made for speed is an experiment, written up whether it worked or not. A change that made no
difference, or made things worse, is a result too, and stays in this folder.

## Method

1. **Hypothesis first.** Before changing anything, write down what should change, by roughly how much, and why.
   Find the "why" with a profile (`node --cpu-prof`, or the event-loop and allocation numbers), not by guessing.
2. **One change at a time,** on its own branch, so that before and after differ in nothing else.
3. **Measure both sides the same way,** on the same machine, the same Node version, nothing else running:
   - micro-benchmarks: `bench/run-micro-ab.sh <base> <experiment> <benchmark> <out-dir>` checks out both commits
     side by side and runs the benchmark from each in turn, alternating, five processes per side, so that slow
     drift in the machine affects both sides alike (`--out <side>.json --append`). Both sides write their files with the
     current checkout's `bench/micro/samples.ts`, so each records `runsPerProcess`; the base must be from M6 on. It then prints
     `node src/bin/report.ts compare before.json after.json`;
   - end-to-end: `bench/run-paired.sh` (or the relevant script) with `LABEL=exp-NN-before` and `LABEL=exp-NN-after`.
4. **Judge with a test, not the median.** Rounds inside one process share its JIT, heap and CPU state, so only
   processes are independent: the compare report tests one median per process (five against five gives p = 0.008
   at best). It gives an exact Mann-Whitney p-value for the
   difference and a 95% bootstrap interval for its size. A change is only claimed when p is below 0.05 and the
   change is at least 2%. The interval is a guide; with a handful of runs it is a little too narrow, which is why
   it does not decide. A test compares noise with itself and checks the rule rarely claims a difference
   (`src/report/compare.test.ts`). EXP-04 showed why: pooling every round made a 2-4% shift in code neither
   build touched look significant. Even per process, a change of a few percent counts only in the case the
   change targets.
5. **Keep the raw files** of both sides in `results/exp-NN/` and link them from the write-up.
6. **Verdict:** keep, revert, or keep for another reason (clearer code at no cost). Merge only what is kept.

## Write-ups

Copy `TEMPLATE.md` to `EXP-NN-short-name.md`.

| # | Experiment | Branch | Verdict |
| --- | --- | --- | --- |
| [01](EXP-01-limiter-clock.md) | Read the clock once per rate-limit decision | `exp-01-limiter-clock` | kept: limiter 37-41% faster |
| [02](EXP-02-pii-single-scan.md) | One raw-body scan when there is nothing to mask | `exp-02-pii-single-scan` | not merged: clean requests 48% faster, requests with personal data 88% slower |
| [03](EXP-03-flat-vectors.md) | All cache vectors in one flat typed array | `exp-03-flat-vectors` | reverted: not faster (failed hypothesis) |
| [04](EXP-04-sse-scan-index.md) | Stream unmasker walks text by position | `exp-04-sse-scan-index` | reverted: no difference; showed that pooled rounds overstate significance |
| [05](EXP-05-semi-space.md) | 64 MB young generation for the gateway | `exp-05-semi-space` | reverted: no difference at 200 rps |
| [06](EXP-06-batched-access-log.md) | Access-log lines written every 50 ms | `exp-06-batched-access-log` | reverted: no gain |
