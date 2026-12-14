Before cd4a45ba5f, after 86b4382329, Node v24.22.1. Medians in ms added.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ttft p50 added | 5 / 5 | 0.36 | 0.19 | -48.5% | -0.99 to 0.60 | 0.421 | no clear difference |
| ttft p99 added | 5 / 5 | 2.75 | 1.47 | -46.6% | -2.95 to 1.07 | 0.421 | no clear difference |
| total p50 added | 5 / 5 | 0.54 | -0.45 | -182.2% | -1.91 to 0.34 | 0.222 | no clear difference |
| total p99 added | 5 / 5 | 2.69 | 1.30 | -51.6% | -3.08 to 0.96 | 0.310 | no clear difference |
