Before cd4a45ba5f, after 0df70843e4, Node v24.22.1. Medians in ns per request.
Each process ran 7 rounds; the test uses each process's median, so "runs" counts processes.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 key | 5 / 5 | 410.97 | 256.02 | -37.7% | -202.44 to -96.20 | 0.008 | faster |
| 1,000 keys | 5 / 5 | 417.50 | 248.53 | -40.5% | -209.16 to -136.85 | 0.008 | faster |
| 100,000 keys | 5 / 5 | 588.49 | 372.37 | -36.7% | -328.06 to -99.94 | 0.008 | faster |
