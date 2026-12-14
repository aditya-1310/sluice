# Running the benchmarks

Benchmarks run on Linux (WSL2 on this machine). Windows timers are too coarse: an idle Node process
there wakes up about every 10 ms instead of every 1 ms, which would blur every measurement.

## One-time setup in WSL

Node 24 lives in `~/sdk/node-v24.22.1` and is on the PATH for login shells. The harness has no runtime
dependencies, so there is nothing to `npm install` on the Linux side.

Work from a clean copy inside the Linux filesystem, not from `/mnt/d`. It is faster, and a clean copy means
the result file records an exact commit with no uncommitted changes:

```bash
git clone /mnt/c/path/to/sluice ~/sluice-bench   # wherever the Windows checkout lives
cd ~/sluice-bench && git checkout <commit or tag to measure>
```

## The noise floor (A/A run)

Before any comparison means anything, measure how much the numbers move when nothing changes:

```bash
bench/run-aa.sh bench/scenarios/aa-stream.json
bench/run-aa.sh bench/scenarios/aa-nonstream.json
```

Each call starts the fake provider on CPU 2, runs the scenario five times from CPU 4, and writes
`results/noise-floor/<time>-<scenario>/` with one JSON file per run and a `noise-floor.md` table.
Close other programs first. Copy the result folder back into the repo and commit it unchanged.

How to read the table: the "spread" column is the largest difference between identical runs, as a
percentage of the median. A later difference between two setups only counts if it is clearly larger.

## The cross-check against autocannon

Checks that the load generator times a request the same way an established tool does. This one needs the
dev tools, so run `npm ci` in the Linux copy first:

```bash
npm ci
bench/cross-check.sh
```

It takes about two and a half minutes and writes `results/cross-check/<time>-cross-check/` with both tools'
raw output and a `cross-check.md` table. The script exits with an error if the tools disagree.
Why it compares one request at a time and not a loaded run: `docs/adr/0002-cross-check-method.md`.

## Checking a run before trusting it

Every result file reports on the load generator itself. Throw the run away if:

- `outcomes` contains `dropped`: the generator hit its in-flight cap.
- `schedLagUs.p99Us` is more than about 1000 (1 ms): requests were sent late.
- `loopDelayMs.p99` is more than a few milliseconds: the generator's event loop was overloaded.
- `env.dirty` is true: the code that ran is not exactly a commit.

## Single commands

```bash
node src/bin/mockllm.ts --port 9000 --profile bench/profiles/steady.json
node src/bin/loadgen.ts --scenario bench/scenarios/aa-stream.json --out run.json
node src/bin/report.ts summary run.json
```
