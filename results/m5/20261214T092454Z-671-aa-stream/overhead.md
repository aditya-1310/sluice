Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 51.64 | 52.28 | 0.63 | 0.62 | 1.22 |
| ttft p99 | 53.57 | 57.64 | 3.30 | 2.10 | 5.58 |
| total p50 | 146.80 | 147.37 | 0.62 | 0.57 | 1.13 |
| total p99 | 148.66 | 152.38 | 3.42 | 1.90 | 4.85 |
