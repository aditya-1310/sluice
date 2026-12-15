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
alternating before and after, seven rounds each of 2,000,000 admit-and-settle pairs. Rounds inside one process
are not independent, so the test compares the five per-process medians on each side.

## Result

Raw files: [results/exp-01/](../../results/exp-01/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 key | 5 / 5 | 410.97 | 256.02 | -37.7% | -202.44 to -96.20 | 0.008 | faster |
| 1,000 keys | 5 / 5 | 417.50 | 248.53 | -40.5% | -209.16 to -136.85 | 0.008 | faster |
| 100,000 keys | 5 / 5 | 588.49 | 372.37 | -36.7% | -328.06 to -99.94 | 0.008 | faster |

Medians in nanoseconds per request.

## Verdict

Keep. About 37-41% less time in the limiter, with every key count; all five processes on one side beat all five
on the other (p = 0.008, the smallest five against five can give). The saving is about
0.15 to 0.2 microseconds per request, which is invisible next to the gateway's total overhead; the change is
kept because it costs nothing in clarity.
