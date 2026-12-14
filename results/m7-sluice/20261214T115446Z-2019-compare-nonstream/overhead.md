Gateway overhead on "compare-nonstream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 145.72 | 146.29 | 0.56 | -0.18 | 0.69 |
| ttft p99 | 147.45 | 149.40 | 1.98 | 1.49 | 2.21 |
| total p50 | 145.78 | 146.38 | 0.57 | -0.13 | 0.73 |
| total p99 | 147.65 | 149.93 | 1.93 | 1.48 | 2.51 |
