# EXP-01: Read the clock once per rate-limit decision

Date: 2026-12-14
Branch: `exp-01-limiter-clock`
Base commit: `cd4a45b`

## Hypothesis

A request through `RateLimiter.admit` reads `performance.now()` up to four times: once in each bucket's
`level()` check and once more in `tryTake` and `takeOnCredit`. `settle` reads it again. Each read crosses into
the runtime and is one of the few non-trivial operations on this path, so reading the clock once per decision
should cut the limiter's time per request noticeably, perhaps by a quarter. The limiter is a small part of a
request (well under a microsecond against about 0.6 ms of gateway overhead), so no end-to-end change is expected.

## Change

`TokenBucket` methods take an optional time; `RateLimiter.admit` and `admitRequestOnly` read the clock once and
pass it to every bucket they touch. Behaviour is unchanged: all limiter and billing tests pass as before.

## Method

Intel Core i7-10870H, WSL2 (kernel 5.15.167.4), Node v24.22.1, load pinned to one core.
`bench/run-micro-ab.sh m6-base exp-01-limiter-clock limiter results/exp-01`: five processes per side,
alternating before and after, seven runs each (35 runs per side) of 2,000,000 admit-and-settle pairs.

## Result

Raw files: [results/exp-01/](../../results/exp-01/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 key | 35 / 35 | 420.26 | 257.79 | -38.7% | -180.70 to -135.75 | <0.001 | faster |
| 1,000 keys | 35 / 35 | 428.06 | 251.80 | -41.2% | -201.72 to -159.62 | <0.001 | faster |
| 100,000 keys | 35 / 35 | 602.67 | 371.78 | -38.3% | -274.30 to -183.26 | <0.001 | faster |

Medians in nanoseconds per request.

## Verdict

Keep. About 40% less time in the limiter, with every key count, far outside the noise. The saving is about
0.15 to 0.2 microseconds per request, which is invisible next to the gateway's total overhead; the change is
kept because it costs nothing in clarity.
