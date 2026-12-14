Cross-check on "cross-check": loadgen measured 300 requests at 5 rps, autocannon 408 one after another.

| metric | loadgen ms | autocannon ms | difference ms | allowed ms | verdict |
| --- | --- | --- | --- | --- | --- |
| total p50 | 147.40 | 146 | 1.40 | 2 | agree |
| total p90 | 148.99 | 147 | 1.99 | 5 | agree |
| total p99 | 152.53 | 150 | 2.53 | - | not judged |
