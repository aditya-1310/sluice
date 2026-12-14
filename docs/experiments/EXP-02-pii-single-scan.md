# EXP-02: One scan of the raw body when there is nothing to mask

Date: 2026-12-14
Branch: `exp-02-pii-single-scan`
Base commit: `cd4a45b`

## Hypothesis

The masking micro-benchmark at M5 showed a request with nothing to mask costing more (54 us) than one with
personal data (36 us). The reason: when the per-string pass finds nothing, `maskRequest` scans the raw body a
second time, as a guard against duplicate JSON keys hiding a copy of a field. A clean request therefore pays
for two full scans. If the raw body contains no backslash, it has no JSON escapes, every string appears in it
exactly as parsed, and no detector can match across the quotes that end a string; a raw scan that finds
nothing then proves the strings hold nothing either. One scan instead of two should roughly halve the cost of
a clean request.

## Change

After parsing, if the raw body has no backslash and a raw scan finds nothing, the request is returned
unchanged. Otherwise the existing path runs. A new test checks 500 random bodies against scanning each string,
and that an email hidden behind `\u0040` is still masked.

## Method

Same machine and procedure as EXP-01: `bench/run-micro-ab.sh m6-base exp-02-pii-single-scan pii results/exp-02`,
35 runs per side, 2,000 calls per run.

## Result

Raw files: [results/exp-02/](../../results/exp-02/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 35 / 35 | 51.05 | 27.73 | -45.7% | -27.83 to -21.66 | <0.001 | faster |
| mask: request with personal data | 35 / 35 | 43.10 | 75.49 | +75.2% | 29.56 to 36.43 | <0.001 | slower |
| unmask: whole reply | 35 / 35 | 8.80 | 8.92 | +1.4% | -0.39 to 1.34 | 0.448 | no clear difference |
| unmask: stream | 35 / 35 | 578.93 | 571.18 | -1.3% | -78.68 to 70.98 | 0.624 | no clear difference |

Medians in microseconds per call.

## Verdict

Not merged: a trade-off, not a win. The hypothesis held for clean requests (46% faster), but the raw scan now
runs first on every request, so a request that does hold personal data pays for it on top of the per-string
pass: 75% slower. Whether that is worth it depends on how much traffic carries personal data, and that is
exactly the traffic masking exists for. A version that helps both cases would have to mask from the raw
positions directly, which is a larger change than this experiment.
