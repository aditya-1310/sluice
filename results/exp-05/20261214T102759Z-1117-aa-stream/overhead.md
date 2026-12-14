Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 51.52 | 51.71 | 0.19 | -0.34 | 0.96 |
| ttft p99 | 53.06 | 54.83 | 1.47 | 0.82 | 3.15 |
| total p50 | 147.01 | 146.51 | -0.45 | -0.71 | 0.44 |
| total p99 | 148.15 | 149.82 | 1.30 | 0.83 | 2.95 |
