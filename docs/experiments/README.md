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
     drift in the machine affects both sides alike (`--out <side>.json --append`). It then prints
     `node src/bin/report.ts compare before.json after.json`;
   - end-to-end: `bench/run-paired.sh` (or the relevant script) with `LABEL=exp-NN-before` and `LABEL=exp-NN-after`.
4. **Judge with a test, not the median.** The compare report gives an exact Mann-Whitney p-value for the
   difference and a 95% bootstrap interval for its size. A change is only claimed when p is below 0.05 and the
   change is at least 2%. The interval is a guide; with a handful of runs it is a little too narrow, which is why
   it does not decide. A test compares noise with itself and checks the rule rarely claims a difference
   (`src/report/compare.test.ts`).
5. **Keep the raw files** of both sides in `results/exp-NN/` and link them from the write-up.
6. **Verdict:** keep, revert, or keep for another reason (clearer code at no cost). Merge only what is kept.

## Write-ups

Copy `TEMPLATE.md` to `EXP-NN-short-name.md`.

| # | Experiment | Branch | Verdict |
| --- | --- | --- | --- |
| 01 | Read the clock once per rate-limit decision | `exp-01-limiter-clock` | not run yet |
