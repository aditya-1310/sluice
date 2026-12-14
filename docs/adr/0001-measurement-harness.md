# ADR 0001: how the measurement harness works

Date: 2026-12-14. Status: accepted.

These choices decide whether any later number can be trusted, and they are awkward to change once results exist.

## Decisions

1. **The fake provider scripts each reply from `seed + request id`, not from arrival order.**
   The load generator names request *i* `"<seed>-<i>"`. The mock hashes that to decide the delay, the reply length
   and any fault. So request `1-42` behaves identically whether it arrives directly or through the gateway,
   which makes direct-vs-gateway runs a fair pair. Rejected: a counter in the mock, because concurrent
   arrivals would be numbered differently on every run.

2. **Load is open loop.** All send times are computed before the run. A slow reply never delays the next request.
   Rejected: "N workers each sending as fast as they get replies", because the load then drops exactly when
   the target struggles and the worst latencies go unmeasured (coordinated omission).

3. **Latency is measured from the intended send time**, not from when the generator got around to sending.
   The gap between the two is reported as scheduling lag. A run with high lag is a broken run, not a slow target.

4. **Every latency sample is kept and percentiles are exact** (nearest rank). The plan first said HDR histograms.
   At these run sizes the raw samples are a few megabytes, exact is simpler to explain, and it needs no dependency.
   Revisit above roughly ten million requests per run.

5. **Only successful requests contribute latency samples.** Failures are counted by kind next to them.
   A fast error must never improve a percentile.

6. **The mock bills what it put on the wire.** Rejected requests (503, 429) bill nothing. A reply cut short by a
   hang or a client disconnect bills the prompt and the tokens actually sent. The gateway's ledger will be
   checked against this in M3.

7. **A token in the mock is a whitespace-separated word.** Not realistic, but exactly predictable, which the
   billing check needs.

## Consequences

- The gateway must forward `x-request-id` unchanged, or paired runs stop lining up.
- The load generator is one Node process on one thread. Its own health (scheduling lag, event-loop delay)
  is in every result so that an overloaded generator is visible. If it becomes the limit, split it across processes.
