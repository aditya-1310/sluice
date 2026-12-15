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
five processes per side, seven rounds of 2,000 calls each; the test uses each
process's median.

## Result

Raw files: [results/exp-02/](../../results/exp-02/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 5 / 5 | 50.12 | 26.13 | -47.9% | -29.53 to -20.83 | 0.008 | faster |
| mask: request with personal data | 5 / 5 | 39.95 | 75.08 | +87.9% | 23.98 to 41.84 | 0.008 | slower |
| unmask: whole reply | 5 / 5 | 7.66 | 9.01 | +17.6% | -1.74 to 1.41 | 0.690 | no clear difference |
| unmask: stream | 5 / 5 | 578.93 | 549.60 | -5.1% | -110.03 to 128.07 | 0.421 | no clear difference |

Medians in microseconds per call.

## Verdict

Not merged: a trade-off, not a win. The hypothesis held for clean requests (48% faster), but the raw scan now
runs first on every request, so a request that does hold personal data pays for it on top of the per-string
pass: 88% slower. Whether that is worth it depends on how much traffic carries personal data, and that is
exactly the traffic masking exists for. A version that helps both cases would have to mask from the raw
positions directly, which is a larger change than this experiment.
