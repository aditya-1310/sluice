Dead primary: "chaos-stream" at 50 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| backup, no circuit breaker | 100.00% | 1177.90 | 1184.47 | none | 2.00 |
| backup + circuit breaker | 100.00% | 177.25 | 180.58 | none | 1.02 |
