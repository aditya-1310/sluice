Before cd4a45ba5f, after ce2a689122, Node v24.22.1. Medians in ms added.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ttft p50 added | 5 / 5 | 0.36 | 1.26 | +247.8% | 0.16 to 1.31 | 0.032 | slower |
| ttft p99 added | 5 / 5 | 2.75 | 1.49 | -45.8% | -2.83 to 1.58 | 0.421 | no clear difference |
| total p50 added | 5 / 5 | 0.54 | 0.45 | -16.9% | -1.07 to 1.24 | 1.000 | no clear difference |
| total p99 added | 5 / 5 | 2.69 | 1.48 | -45.1% | -2.80 to 1.54 | 0.548 | no clear difference |
