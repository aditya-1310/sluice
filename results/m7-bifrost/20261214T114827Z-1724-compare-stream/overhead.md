Gateway overhead on "compare-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.77 | 52.13 | 1.23 | 0.40 | 2.26 |
| ttft p99 | 53.04 | 54.79 | 1.81 | 1.04 | 6.01 |
| total p50 | 146.79 | 147.84 | 1.23 | 0.15 | 2.14 |
| total p99 | 148.28 | 149.98 | 1.74 | 1.13 | 6.00 |
