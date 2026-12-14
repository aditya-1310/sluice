Exact cache: "cache-replay" at 100 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| no cache | 100.00% | 147.17 | 151.20 | none | 1.00 |
| exact cache | 100.00% | 0.72 | 148.94 | none | 0.30 |

6549 requests in the ledger.

| key | requests | input tokens | cached input | cache writes | output tokens | cost $ |
| --- | --- | --- | --- | --- | --- | --- |
| bench | 1942 | 100984 | 0 | 0 | 38840 | 0.640860 |

- 0 with estimated token counts (the reply reported no usage); their tokens and cost are estimates.
- 0 with no price for their model; their tokens are counted, their cost is not.
- 0 ended at a different provider than the one tried first, which usually means paying for input the first provider had cached.
- 4607 answered from the gateway's cache, not billed and not in the table; at list prices they would have cost $1.520310.
