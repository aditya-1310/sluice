# EXP-06: Access-log lines written together every 50 ms

Date: 2026-12-14
Branch: `exp-06-batched-access-log`
Base commit: `cd4a45b`

## Hypothesis

The gateway writes one access-log line per request to standard output, which in the benchmark (and in most
deployments) is a file. Node writes to files synchronously, so each request costs a system call on the event
loop. Collecting lines and writing them together every 50 ms (about ten lines per write at 200 requests per
second) should lower the added latency, mostly at p99.

## Change

`src/bin/sluice.ts` passes the gateway a log function that collects lines and flushes them on a 50 ms timer,
and once more on shutdown. A crash can now lose up to 50 ms of log lines.

## Method

Same as EXP-05: paired end-to-end runs on the base and on the branch in the same session, compared with
`overhead-samples` and `compare`.

## Result

Raw files: [results/exp-06/](../../results/exp-06/), base run in [results/exp-e2e-before/](../../results/exp-e2e-before/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ttft p50 added | 5 / 5 | 0.36 | 1.26 | +247.8% | 0.16 to 1.31 | 0.032 | slower |
| ttft p99 added | 5 / 5 | 2.75 | 1.49 | -45.8% | -2.83 to 1.58 | 0.421 | no clear difference |
| total p50 added | 5 / 5 | 0.54 | 0.45 | -16.9% | -1.07 to 1.24 | 1.000 | no clear difference |
| total p99 added | 5 / 5 | 2.69 | 1.48 | -45.1% | -2.80 to 1.54 | 0.548 | no clear difference |

Medians in milliseconds added by the gateway.

## Verdict

Revert. The hoped-for p99 improvement is not there. The test calls the time to first token slower, but the
change only touches log lines written after a reply ends, so it cannot plausibly delay a first token; with five
pairs and p = 0.032, among the eight end-to-end comparisons in this round, one chance "difference" is expected.
Either way there is no gain, and the change gives up log lines on a crash, so it is not worth keeping.
