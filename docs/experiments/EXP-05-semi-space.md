# EXP-05: A larger young generation for the gateway process

Date: 2026-12-14
Branch: `exp-05-semi-space`
Base commit: `cd4a45b`

## Hypothesis

Every request allocates short-lived objects (headers, buffers, the parsed body). With Node's default
semi-space of 16 MB, the young generation fills often and each scavenge pauses the event loop briefly, which
should show at p99. A 64 MB semi-space (`--max-semi-space-size=64`) means fewer scavenges, so the added p99
latency should drop, while p50 should not move.

## Change

The gateway process is started with `--max-semi-space-size=64` (in `bench/run-paired.sh` and the `sluice`
npm script). No code changes.

## Method

Same machine as EXP-01. End to end: `bench/run-paired.sh bench/scenarios/aa-stream.json` (five direct/gateway
pairs, 200 requests per second for 30 s per run, three processes on three cores) once on the base and once on
the branch, one after the other in the same session. `node src/bin/report.ts overhead-samples` turns each set
of pairs into the added milliseconds per pair, which are then compared.

## Result

Raw files: [results/exp-05/](../../results/exp-05/), base run in [results/exp-e2e-before/](../../results/exp-e2e-before/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ttft p50 added | 5 / 5 | 0.36 | 0.19 | -48.5% | -0.99 to 0.60 | 0.421 | no clear difference |
| ttft p99 added | 5 / 5 | 2.75 | 1.47 | -46.6% | -2.95 to 1.07 | 0.421 | no clear difference |
| total p50 added | 5 / 5 | 0.54 | -0.45 | -182.2% | -1.91 to 0.34 | 0.222 | no clear difference |
| total p99 added | 5 / 5 | 2.69 | 1.30 | -51.6% | -3.08 to 0.96 | 0.310 | no clear difference |

Medians in milliseconds added by the gateway.

## Verdict

Revert. No difference that five pairs can tell from noise. The medians moved by half, but the spread within
each side is larger than the move (the added p99 ranged over about 2 ms within one side), and at 200 requests
per second the gateway is mostly idle, so collection pauses are rare either way. If garbage collection matters,
it will be under heavier load; this run cannot say.
