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
five processes per side, seven rounds each; the test uses each process's median.
The stream case pushes the whole 16 KiB stream (about 200 events) in one chunk.

## Result

Raw files: [results/exp-04/](../../results/exp-04/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 5 / 5 | 53.74 | 54.06 | +0.6% | -6.61 to 6.55 | 1.000 | no clear difference |
| mask: request with personal data | 5 / 5 | 42.61 | 41.30 | -3.1% | -4.77 to 2.89 | 0.222 | no clear difference |
| unmask: whole reply | 5 / 5 | 8.38 | 8.19 | -2.2% | -1.62 to 0.77 | 0.310 | no clear difference |
| unmask: stream | 5 / 5 | 566.38 | 568.89 | +0.4% | -40.31 to 60.89 | 0.690 | no clear difference |

Medians in microseconds per call.

## Verdict

Revert. The case the change targets, the stream, did not move. V8 makes `slice` cheap (a slice refers to the
original string instead of copying it), so there was no repeated copying to remove; the time goes into parsing
and re-encoding each event's JSON.

The first version of this report pooled all 35 rounds per side and called two untouched cases faster, by 2.5%
and 3.5%. That was the more useful finding: rounds inside one process share its JIT and heap state, so they are
not independent, and pooling them made a few-percent shift between two builds look significant. Tested on one
median per process, as the compare report now does, no case differs. Even so, two builds that differ anywhere
can move unrelated code by a few percent (code placement, JIT decisions), so a small micro-benchmark change
counts only in the case the change targets.
