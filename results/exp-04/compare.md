Before cd4a45ba5f, after fed0066ed5, Node v24.22.1. Medians in us per call.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 35 / 35 | 53.85 | 53.80 | -0.1% | -5.04 to 0.44 | 0.309 | no clear difference |
| mask: request with personal data | 35 / 35 | 42.79 | 41.73 | -2.5% | -4.28 to 0.09 | 0.035 | faster |
| unmask: whole reply | 35 / 35 | 8.46 | 8.16 | -3.5% | -0.72 to -0.06 | 0.011 | faster |
| unmask: stream | 35 / 35 | 566.38 | 575.99 | +1.7% | -17.63 to 58.56 | 0.889 | no clear difference |
