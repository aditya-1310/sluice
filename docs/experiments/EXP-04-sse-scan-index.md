# EXP-04: Stream unmasker walks pending text by position

Date: 2026-12-14
Branch: `exp-04-sse-scan-index`
Base commit: `cd4a45b`

## Hypothesis

Unmasking a 16 KiB stream takes about 570 us, far more per byte than unmasking a whole reply. `SseUnmasker.push`
cuts the pending text after every event (`pending = pending.slice(...)`) and searches it again from the start.
With many events in one chunk this looked like repeated copying, so walking the text by position and cutting it
once at the end should make the stream case clearly faster.

## Change

`push` uses one global regular expression and its position to find each event boundary, and slices the pending
text once after the loop. Output is identical; all masking tests pass.

## Method

Same machine and procedure as EXP-01: `bench/run-micro-ab.sh m6-base exp-04-sse-scan-index pii results/exp-04`,
35 runs per side. The stream case pushes the whole 16 KiB stream (about 200 events) in one chunk.

## Result

Raw files: [results/exp-04/](../../results/exp-04/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 35 / 35 | 53.85 | 53.80 | -0.1% | -5.04 to 0.44 | 0.309 | no clear difference |
| mask: request with personal data | 35 / 35 | 42.79 | 41.73 | -2.5% | -4.28 to 0.09 | 0.035 | faster |
| unmask: whole reply | 35 / 35 | 8.46 | 8.16 | -3.5% | -0.72 to -0.06 | 0.011 | faster |
| unmask: stream | 35 / 35 | 566.38 | 575.99 | +1.7% | -17.63 to 58.56 | 0.889 | no clear difference |

Medians in microseconds per call.

## Verdict

Revert. The case the change targets, the stream, did not move. V8 makes `slice` cheap (a slice refers to the
original string instead of copying it), so there was no repeated copying to remove; the time goes into parsing
and re-encoding each event's JSON.

The two "faster" rows are the more useful finding: this change did not touch request masking or whole-reply
unmasking, yet the test called both faster, by 2.5% and 3.5%. Two builds that differ anywhere can shift
unrelated code by a few percent (code placement, JIT decisions), so a micro-benchmark difference of a few
percent is not a finding on its own, even with a small p-value. Claims from these benchmarks need either a
change well above 5% or a matching change in the case the code actually touches.
