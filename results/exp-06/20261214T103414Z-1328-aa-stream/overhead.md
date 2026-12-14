Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.61 | 51.88 | 1.26 | 0.58 | 1.68 |
| ttft p99 | 52.99 | 54.74 | 1.49 | 0.63 | 3.77 |
| total p50 | 146.98 | 147.14 | 0.45 | -0.53 | 1.45 |
| total p99 | 148.05 | 149.67 | 1.48 | 0.76 | 3.16 |
