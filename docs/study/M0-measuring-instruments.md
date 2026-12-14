# M0 study guide: the measuring instruments

M0 builds no gateway. It builds the two tools that every later number depends on:
a fake LLM provider (`mockllm`) and a load generator (`loadgen`). If these are wrong, every result after them is wrong,
so this is the part to understand best.

## What exists

| Piece | Files | What it does |
|---|---|---|
| Fake provider | `src/mockllm/` | Answers like an LLM API. Delay, reply length and failures are scripted, not random at run time. Keeps its own bill. |
| Load generator | `src/loadgen/` | Sends requests on a fixed timetable and measures how long replies take. |
| Stream parser | `src/sse/parser.ts` | Turns raw network chunks into complete stream events. |
| Statistics | `src/stats/` | Exact percentiles; a random generator that can be seeded. |
| Report | `src/report/` | Turns result files into tables, including the run-to-run noise table. |

## Read the code in this order

1. `src/stats/summary.ts` (about 50 lines). Start here; it is plain arithmetic.
2. `src/loadgen/schedule.ts`. Read the comment at the top twice.
3. `src/mockllm/profile.ts`, function `scriptFor`. This is the trick that makes paired runs fair.
4. `src/sse/parser.ts`, then its test file. The tests show the awkward inputs.
5. `src/mockllm/server.ts`, function `chat`. Follow one streaming request from top to bottom.
6. `src/loadgen/runner.ts`. The hardest file. Read `send` first, then the dispatcher loop.
7. `docs/adr/0001-measurement-harness.md`. The reasons, in one page.

## The seven ideas

**1. Open loop versus closed loop.**
A closed-loop tester sends a request, waits for the reply, then sends the next. If the server freezes for two
seconds, the tester also stops sending for two seconds, so it records one slow request instead of the hundreds
that real users would have suffered. That mistake is called coordinated omission. An open-loop tester decides
all send times in advance and keeps to them no matter what. `buildSchedule` produces that timetable.
Watch it happen in `docs/explainers/open-vs-closed-loop.html`.

**2. Measure from when the request should have been sent.**
If the generator itself is running late, a user would still have been waiting. So latency starts at the
intended send time. The lateness is also reported on its own as scheduling lag; if it is large, the
generator was the bottleneck and the run is thrown away.

**3. Scripts keyed by request id.**
The mock does not roll dice when a request arrives. It hashes `seed + request id` and derives the delay, the
reply length and any fault from that hash. Request `1-42` therefore behaves the same on every run, and the
same whether it comes directly or through the gateway. Without this, two runs would be comparing different work.

**4. Streams arrive in arbitrary pieces.**
A stream is a series of `data: ...` lines, each event ended by a blank line. The network does not respect those
boundaries: one chunk can hold three events, or half of one, or half of a single character. The parser keeps
the unfinished tail and only hands out complete events. The gateway will face the same problem in M1.

**5. Percentiles, not averages.**
p99 = the value that 99% of requests were faster than. Averages hide the slow tail, and the slow tail is what
users notice. The code keeps every sample and sorts them, so the percentile is an actual measured value.

**6. The noise floor.**
Run the identical test five times and the numbers still differ a little. That difference is the noise floor.
A claim like "the gateway adds 0.4 ms" is only meaningful if 0.4 ms is clearly bigger than the noise.

**7. "The same rate" is not the same load.**
The first cross-check ran both tools at 200 requests per second and they disagreed. The cause was not a clock
bug. autocannon's rate limit sent 100 requests in the same instant, twice a second; ours sends one every 5 ms.
A burst of 100 queues up inside the server, so each request really is slower. The arrival pattern is part of
the test. Read `docs/adr/0002-cross-check-method.md`; it is the best story in M0 to tell in an interview.

## Try it yourself

1. Run `npm test` and read the test names top to bottom. They describe the behaviour in plain sentences.
2. In `src/loadgen/runner.test.ts`, find the open-loop test. Predict `peakInFlight` if the rate were 100 instead of 40, then change it and check. (Rule: requests in flight is about rate x reply time.)
3. Start the mock and call it with curl, once with `"stream": true` and once without. Send the same `x-request-id` twice and compare the replies.
4. Set `"errorRate": 0.2` in a copy of `bench/profiles/steady.json`, run a scenario, and find the failures in the result file. Check that the latency numbers ignore them.
5. Break something on purpose: in `sleepUntil`, return immediately. Which tests fail, and why those?

## Eleven interview questions

1. **What is coordinated omission and how does your load generator avoid it?**
   See idea 1. Send times are fixed before the run; latency is measured from the intended time.
2. **Why measure from the intended send time rather than the actual one?**
   Because a late send is waiting time a real user would have experienced. Measuring from the actual send hides generator delays inside "good" numbers.
3. **Your load generator is single-threaded JavaScript. How do you know it is not the bottleneck?**
   Each result records scheduling lag, event-loop delay and dropped requests. If any is high the run is rejected. If it ever becomes the limit, it can be split across processes.
4. **Why is the fake provider deterministic, and what would go wrong if it were not?**
   Paired runs (direct versus through the gateway) must do identical work. With run-time randomness the two runs would get different delays and the difference would be noise, not gateway overhead.
5. **Why hash the request id instead of numbering requests as they arrive?**
   With concurrency, arrival order changes from run to run, so "request number 42" would be a different request each time.
6. **Why p99 instead of the average? Why keep every sample?**
   The average hides the tail. Keeping every sample gives exact percentiles and costs only a few megabytes at these sizes.
7. **A stream chunk ends in the middle of an event. What does your parser do?**
   It keeps the partial line in a buffer, returns nothing for it, and completes the event when the rest arrives. Same for a multi-byte character split across chunks.
8. **Why are failed requests left out of the latency numbers?**
   An error that returns in 2 ms would make the p50 look better. Failures are counted separately, by kind.
9. **What does the mock bill when a stream is cut halfway?**
   The prompt, plus the tokens it actually sent. That rule is what the gateway's cost ledger will be checked against.
10. **What is a noise floor and what did yours turn out to be?**
    See idea 6. Fill in the second half after running `bench/run-aa.sh` yourself.
11. **How do you know your home-made load generator is correct?**
    It is cross-checked against autocannon, one request at a time, on the same target. The first attempt at a
    loaded comparison failed, and finding out why (bursty versus even arrivals) is documented in ADR 0002.
