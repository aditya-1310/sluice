Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 51.01 | 51.87 | 0.75 | 0.29 | 1.26 |
| ttft p99 | 53.56 | 57.75 | 3.97 | 2.20 | 12.22 |
| total p50 | 146.37 | 146.91 | 0.54 | -0.08 | 1.37 |
| total p99 | 148.71 | 152.43 | 2.98 | 1.71 | 11.08 |
