Before cd4a45ba5f, after 7e7422e9e3, Node v24.22.1. Medians in us per search.
Each process ran 7 rounds; the test uses each process's median, so "runs" counts processes.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 vectors | 5 / 5 | 599.31 | 658.43 | +9.9% | -17.31 to 79.34 | 0.151 | no clear difference |
| 10,000 vectors | 5 / 5 | 6029.72 | 6062.08 | +0.5% | -676.41 to 598.57 | 0.548 | no clear difference |
| 50,000 vectors | 5 / 5 | 31100.09 | 30330.33 | -2.5% | -3477.91 to 3893.45 | 0.690 | no clear difference |
