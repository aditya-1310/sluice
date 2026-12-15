Before cd4a45ba5f, after fed0066ed5, Node v24.22.1. Medians in us per call.
Each process ran 7 rounds; the test uses each process's median, so "runs" counts processes.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 5 / 5 | 53.74 | 54.06 | +0.6% | -6.61 to 6.55 | 1.000 | no clear difference |
| mask: request with personal data | 5 / 5 | 42.61 | 41.30 | -3.1% | -4.77 to 2.89 | 0.222 | no clear difference |
| unmask: whole reply | 5 / 5 | 8.38 | 8.19 | -2.2% | -1.62 to 0.77 | 0.310 | no clear difference |
| unmask: stream | 5 / 5 | 566.38 | 568.89 | +0.4% | -40.31 to 60.89 | 0.690 | no clear difference |
