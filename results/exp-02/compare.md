Before cd4a45ba5f, after 97e467995e, Node v24.22.1. Medians in us per call.
Each process ran 7 rounds; the test uses each process's median, so "runs" counts processes.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 5 / 5 | 50.12 | 26.13 | -47.9% | -29.53 to -20.83 | 0.008 | faster |
| mask: request with personal data | 5 / 5 | 39.95 | 75.08 | +87.9% | 23.98 to 41.84 | 0.008 | slower |
| unmask: whole reply | 5 / 5 | 7.66 | 9.01 | +17.6% | -1.74 to 1.41 | 0.690 | no clear difference |
| unmask: stream | 5 / 5 | 578.93 | 549.60 | -5.1% | -110.03 to 128.07 | 0.421 | no clear difference |
