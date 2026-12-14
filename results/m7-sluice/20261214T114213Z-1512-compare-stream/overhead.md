Gateway overhead on "compare-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.66 | 51.85 | 1.25 | -0.24 | 1.73 |
| ttft p99 | 53.04 | 54.56 | 1.50 | 1.16 | 5.68 |
| total p50 | 145.80 | 146.65 | 0.78 | -0.64 | 1.77 |
| total p99 | 148.45 | 149.65 | 1.34 | 1.01 | 4.52 |
