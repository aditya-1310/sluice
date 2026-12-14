Flaky primary: "chaos-stream" at 50 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| no retries (v0 behaviour) | 83.90% | 147.35 | 3148.34 | http_429 130, http_5xx 294, stream_truncated 59 | 1.00 |
| retries, primary only | 97.00% | 147.55 | 1260.36 | http_429 5, http_5xx 11, stream_truncated 74 | 1.24 |
| retries + backup provider | 98.03% | 147.61 | 1178.58 | stream_truncated 59 | 1.20 |
