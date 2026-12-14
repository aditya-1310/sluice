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

## Gateway overhead (paired runs)

What the gateway adds, measured as pairs: the same scenario sent straight to the fake provider and through
the gateway.

```bash
bench/run-paired.sh bench/scenarios/aa-stream.json
bench/run-paired.sh bench/scenarios/aa-nonstream.json
```

Each call starts the fake provider, the gateway and the load generator on three separate cores, runs five
pairs (alternating which side goes first) and writes `results/v0/<time>-<scenario>/` with every run, the
provider's ledger for every run, the gateway's config and access log, and an `overhead.md` table.
Set `LABEL=something` to write under `results/something/` instead of `results/v0/`.

The script generates a throwaway client key for the run; it is passed to the load generator through an
environment variable and is never written to disk. It stops with an error if the provider's ledger differs
between the two sides of a pair, because then the two runs did not do the same work.

Read the table against the noise floor: an added latency smaller than the spread between identical runs
is not a finding.

## Behaviour under failure (chaos runs)

```bash
bench/run-chaos.sh
```

Starts two fake providers (a misbehaving primary and a healthy backup) and runs the chaos scenario through
the gateway with different resilience settings, restarting the gateway for each so no state carries over:

- **Flaky primary** (10% errors, 5% rate limits, 5% three-second stalls, 2% streams that hang):
  no retries, retries against the primary only, and retries with the backup.
- **Dead primary** (every request stalls for 20 s): backup without a circuit breaker, and with one.

Takes about seven minutes and writes `results/m2/<time>-chaos/` with every run, the gateway config and access log
per setting, and two tables. The last column, provider requests per client request, is the extra load the
settings put on providers.

## Usage and cost

With `ledgerPath` set, the gateway appends one line per forwarded request. To total it per key:

```bash
node src/bin/report.ts usage usage.jsonl sluice.json
```

Costs come from `prices` in the config and are exact to the micro-dollar however many requests are summed.
The test suite checks the ledger against the fake provider's own count under injected errors, rate limits and
hangs (`src/gateway/limits-ledger.test.ts`, "billing check").

## Caching

Exact-cache replay, with and without the cache, on traffic where each request's prompt is drawn from a pool
of 2,000 (`distinctPrompts`), so a known share repeats:

```bash
bench/run-cache.sh
```

The semantic cache is measured differently, because its savings mean nothing without its error rate. Collect a
set of labelled prompt pairs (one JSON object per line: `{"a": "...", "b": "...", "duplicate": true}`), point the
tool at the embeddings endpoint the gateway will use, and read the table:

```bash
node src/bin/cache-eval.ts --pairs pairs.jsonl --embeddings-url http://127.0.0.1:9000 --model <embedding model>
```

For each threshold it reports the hit rate, the false-hit rate (hits that were really different questions) and the
duplicates missed. Choose the threshold from this table, and quote any semantic-cache saving together with the
false-hit rate at that threshold. `bench/data/sample-pairs.jsonl` is a six-line sample for trying the tool; it is
far too small to measure anything. The fake provider's embeddings only compare words, not meaning, so real numbers
need a real embedding model.

## Masking personal data

How well the detectors find personal data, per kind:

```bash
node src/bin/pii-eval.ts --samples bench/data/pii-samples.jsonl
```

`bench/data/pii-samples.jsonl` is twenty hand-written lines that include hard cases on purpose (numbers written in
words, obfuscated emails, version strings that look like IP addresses). It shows how to read the tool; published
precision and recall need a larger labelled set.

What masking costs per request and reply:

```bash
node bench/micro/pii.ts
```

## Limiter and vector micro-benchmarks

```bash
node bench/micro/limiter.ts
node bench/micro/vector.ts
```

Time per request spent in the rate limiter alone (1, 1,000 and 100,000 keys), and time per brute-force
semantic-cache search (1,000, 10,000 and 50,000 vectors). Run on the same machine before and after a change;
`bench/run-micro-ab.sh` checks out two commits side by side and alternates processes between them (see
`docs/experiments/README.md`).

## Public-data evaluations

Semantic-cache threshold sweep on Quora Question Pairs (with `BAAI/bge-small-en-v1.5` served locally by
`fastembed`) and personal-data precision/recall on `ai4privacy/pii-masking-200k` (ADR 0008):

```bash
python3 -m venv .venv
.venv/bin/pip install fastembed==0.9.1 pyarrow==26.0.1
PYTHON=.venv/bin/python bench/run-evals.sh
```

Raw datasets are downloaded to `data/raw/` (git-ignored) and sampled with a fixed seed (`1`). Only the
evaluation tables and provenance files are written under `results/cache-eval/` and `results/pii-eval/`.

## Comparing with Bifrost (Go)

Measures sluice and Bifrost in the same session, on the same streamed and non-streamed scenarios, against the
same fake provider and CPU pinning (ADR 0008):

```bash
BIFROST_BIN=/path/to/bifrost-http bench/run-compare.sh
```

Results and both gateways' configs are written under `results/m7-sluice/` and `results/m7-bifrost/`.

## Updating the README tables

```bash
node src/bin/readme.ts          # rewrites the results block of README.md from results/
node src/bin/readme.ts --check  # exits 1 if README.md is out of date (run in CI)
```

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
