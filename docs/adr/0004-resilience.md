# ADR 0004: timeouts, retries, circuit breaker and fallback

Date: 2026-12-14. Status: accepted.

v0 waits forever on a provider that never answers and gives up on the first error. M2 makes the gateway
survive misbehaving providers without hiding what happened and without making outages worse.

## The one rule everything follows

**A request can be retried or moved to another provider only until the first byte of a reply has been sent to
the client.** After that the client has seen part of one provider's answer, and switching would splice two
different answers together. Failures after that point break the client's reply (as in v0) and are counted.

## Decisions

1. **Several providers per surface, tried in order.** `upstreams.openai` (and `anthropic`) may be a single
   provider or a list. The first healthy one is used; the next is the fallback.

2. **Three timeouts, because "slow" means three different things.**
   - `connectTimeoutMs` (default 5 s): no connection to the provider.
   - `firstByteTimeoutMs` (default 60 s): connected, but no response headers. Can be retried.
   Waiting for a free pooled connection (when `maxSocketsPerUpstream` is reached) is bounded by
   `connectTimeoutMs` too, but it is the gateway's own limit: it is not held against the provider, and the
   request moves to another provider or gets a 503 `gateway_busy`.
   - `idleTimeoutMs` (default 60 s): the reply started, then went quiet. Cannot be retried; the reply is broken off.
   One total timeout would either cut off long, healthy streams or wait far too long for a dead provider.

3. **What is retried.** Before any reply byte reaches the client: connection failures, a first-byte timeout,
   and provider responses 429, 500, 502, 503 and 504. Everything else is relayed as it is: other 4xx errors
   are the client's problem, and a refusal is a normal 200 response.

4. **How many retries: an attempt limit and a retry budget.**
   - At most `maxAttempts` (default 3) tries per request.
   - A second try at a provider the request has already used draws from a shared budget that grows by 0.1
     for every new request and holds at most 100. During an outage, when every request fails, this caps the
     extra load on the failing provider at about 10% instead of tripling the traffic to a provider that is
     already struggling. A floor of 10 retries per second keeps the budget usable at low traffic.
   - Moving to a provider the request has not tried yet is free. It adds no load to the failing provider.
     The first version charged these moves to the budget as well, and the chaos run showed the cost: with the
     primary dead and no breaker, only about a third of requests reached the healthy backup, because the
     budget ran dry within seconds.
   - A dead pooled connection is the exception. If a request fails on a connection that was being reused and no
     response arrived, the provider most likely closed the idle connection just as it was picked. That attempt
     is retried once, at once, on a fresh connection, without using the budget. This closes the gap noted in ADR 0003.

5. **Backoff.** Moving to a different provider happens at once. A second try at the same provider waits a short
   random time (full jitter, 50 ms base, doubling). When a provider sends `Retry-After` longer than 2 s, the gateway
   does not wait it out on the client's time: it moves on to another provider, or relays the 429. The same applies
   to a 503 that carries `Retry-After`. A value that cannot be read counts as too long.

6. **Circuit breaker per provider.**
   - Closed: requests flow. Five failures in a row open it.
   - Open: the provider is skipped for `openMs` (default 10 s).
   - Half-open: after that, one request is let through as a probe. Success closes the breaker, failure opens it again.
   - Failures are connection failures, timeouts, 5xx responses and replies that break off. A reply counts as
     a success only when it has arrived in full; counting it at the headers would let a provider whose replies
     always break off halfway reset its own failure count forever. A 429 is not a failure
     (the provider is healthy, just busy) and neither is a client disconnect, which says nothing about the provider.
   - When every provider for a surface is open, the gateway answers 503 at once instead of waiting.

7. **Connection caps, the other half of ADR 0003's known limits.** The gateway accepts at most `maxConnections`
   client connections (default 10 000) and opens at most `maxSocketsPerUpstream` connections to each provider
   (default 512). With timeouts in place, a cap can no longer turn one stalled provider into a permanent queue.

8. **The fake provider varies its behaviour per attempt.** It scripts each reply from the request id; a retry
   carries the same id, so it would get the same fault and every retry would fail. The mock now counts how often
   it has seen an id and scripts attempt *n* from `id#n`. The first attempt is unchanged, so paired runs from M1
   still line up, and repeated runs still behave identically.

## Measured in M2

Chaos runs (`bench/run-chaos.sh`): two fake providers, the first with injected errors, rate limits, latency
spikes and hangs, the second healthy. The same scenario is run with resilience off (one attempt, no breaker,
no fallback) and on. Reported: success rate, latency, and how many attempts were made.

## Not in M2

- Hedged requests (sending a second copy before the first fails): an M6 experiment, because it trades extra
  provider cost for lower tail latency, and that trade needs measuring.
- Shared breaker state across several gateway processes.
