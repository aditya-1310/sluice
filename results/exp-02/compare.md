Before cd4a45ba5f, after 97e467995e, Node v24.22.1. Medians in us per call.
A change is claimed only when the Mann-Whitney p is below 0.05 and the change is at least 2%;
the 95% bootstrap interval is a guide to its size.

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mask: request with nothing to mask | 35 / 35 | 51.05 | 27.73 | -45.7% | -27.83 to -21.66 | <0.001 | faster |
| mask: request with personal data | 35 / 35 | 43.10 | 75.49 | +75.2% | 29.56 to 36.43 | <0.001 | slower |
| unmask: whole reply | 35 / 35 | 8.80 | 8.92 | +1.4% | -0.39 to 1.34 | 0.448 | no clear difference |
| unmask: stream | 35 / 35 | 578.93 | 571.18 | -1.3% | -78.68 to 70.98 | 0.624 | no clear difference |
