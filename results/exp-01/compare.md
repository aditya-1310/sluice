Before cd4a45ba5f, after 0df70843e4, Node v24.22.1. Medians in ns per request.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 key | 35 / 35 | 420.26 | 257.79 | -38.7% | -180.70 to -135.75 | <0.001 | faster |
| 1,000 keys | 35 / 35 | 428.06 | 251.80 | -41.2% | -201.72 to -159.62 | <0.001 | faster |
| 100,000 keys | 35 / 35 | 602.67 | 371.78 | -38.3% | -274.30 to -183.26 | <0.001 | faster |
