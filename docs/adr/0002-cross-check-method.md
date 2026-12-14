# ADR 0002: how the load generator is checked against autocannon

Date: 2026-12-14. Status: accepted.

## Why a cross-check at all

Every published number comes from `loadgen`, which was written for this project. If it measured time
wrongly, nothing would reveal it. Comparing it with autocannon, an established and independently
written tool, on the same target is a cheap way to catch that.

## What was tried first, and why it was wrong

First attempt: both tools at 200 requests per second against the fake provider. They disagreed, with
autocannon reporting clearly higher latency at the median and far higher at the 99th percentile.
The run is not kept as a result; it was a diagnostic by the coding agent, not an owner-run experiment.

The cause was not the clocks. It was the arrival pattern:

- `loadgen` spaces requests evenly: at 200 per second, one every 5 ms.
- autocannon's rate limit (`--overallRate`) does not space requests. Pointed at a small server that logged
  arrival times, with 100 connections and a limit of 200 per second, it delivered 100 requests in the same
  instant, about twice a second. A hundred simultaneous requests queue up inside a single-threaded target
  and inside autocannon itself, so each one really does take longer.
- Without a warm-up, autocannon's numbers also included opening its 100 connections.

Two more things to know about autocannon when a rate is set:

- By default it "corrects for coordinated omission" by adding made-up samples to its latency histogram.
  A quick probe produced tens of thousands of latency samples for a few hundred requests. `-C` turns
  that off. `crossCheck` refuses any autocannon result that has more samples than requests.
- It reports latency in whole milliseconds.

## Decision

Compare the tools only where they do the same thing: **one request at a time**.

- `loadgen` runs `bench/scenarios/cross-check.json`: 5 requests per second, evenly spaced, so each reply
  (about 150 ms with the steady profile) is finished before the next request goes out.
- autocannon runs with one connection and no rate limit: each request goes out when the previous reply arrives.
- Both get a short warm-up that is left out of the numbers.
- They agree if the 50th percentiles are within 2 ms and the 90th within 5 ms. autocannon's whole-millisecond
  rounding alone accounts for up to 1 ms.
- The 99th percentile is printed but not judged. One-at-a-time runs are slow to collect, so a run has a few
  hundred samples and its p99 is the third or fourth slowest request. The first version of this check did
  judge p99: in a 20-second trial with about a hundred samples per tool the medians matched to about half a
  millisecond while the p99s, each a single request, were 5 ms apart. The slowest few requests also differ
  for a real reason: `loadgen` wakes from a timer for every request and counts any late wake-up as latency
  (on purpose, see ADR 0001), while autocannon sends the moment the previous reply lands.

## What this does and does not show

It shows that `loadgen` times a single request the same way an independent tool does.

It does not show that `loadgen` is right under high load. That is covered differently: every result
records the generator's own scheduling lag and event-loop delay, and a run where those are high is rejected.

## Open question for the experiment log

In the agent's trial of the final method the medians agreed to within a millisecond, and `loadgen` read a few
milliseconds higher at the 90th percentile, inside the tolerance. A possible reason, not tested: at 5 requests
per second everything sits idle for about 50 ms between requests, and waking up from idle costs time, whereas
autocannon's back-to-back requests never let anything go idle. Test it by raising the rate until the idle gap
is a few milliseconds (about 6.5 requests per second with the steady profile) and seeing whether the gap shrinks.

## Lesson worth keeping

Two load tools set to "the same rate" can put very different load on a server. The arrival pattern
(even, random, or bursty) is part of the test, and a latency number without it is incomplete.
