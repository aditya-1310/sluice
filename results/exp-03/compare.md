Before cd4a45ba5f, after 7e7422e9e3, Node v24.22.1. Medians in us per search.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 vectors | 35 / 35 | 621.61 | 653.25 | +5.1% | -12.35 to 70.69 | 0.001 | slower |
| 10,000 vectors | 35 / 35 | 5964.82 | 6062.08 | +1.6% | -207.75 to 219.41 | 0.019 | no clear difference |
| 50,000 vectors | 35 / 35 | 29745.01 | 30853.57 | +3.7% | -1389.75 to 3326.58 | 0.008 | slower |
