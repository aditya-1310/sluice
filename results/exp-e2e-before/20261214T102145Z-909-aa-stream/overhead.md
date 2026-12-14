Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.83 | 51.55 | 0.36 | 0.10 | 1.08 |
| ttft p99 | 53.20 | 55.78 | 2.75 | 1.11 | 4.22 |
| total p50 | 145.82 | 146.33 | 0.54 | -0.79 | 1.47 |
| total p99 | 148.26 | 150.57 | 2.69 | 1.08 | 4.06 |
