# ADR 0005: rate limits and the usage ledger

Date: 2026-12-14. Status: accepted.

M3 lets an operator cap what each client key may use, and records exactly what each key did use. The
record must agree with what the provider itself counted; that agreement is tested.

## Decisions

1. **Two limits per key, both optional:** requests per minute (`rpm`) and tokens per minute (`tpm`), set on
   the key's entry in the config. A key without them is unlimited.

2. **Token buckets.** Each limit is a bucket that holds one minute's allowance and refills continuously
   (an `rpm` of 600 refills one request every 100 ms). This allows short bursts up to the allowance and
   enforces the average over time. Fixed one-minute windows were rejected: they allow twice the limit
   across a window boundary.

3. **Tokens are estimated before the request and corrected after it.** The true count is only known when the
   provider reports it. Before forwarding, the gateway estimates: request bytes / 4 for the input, plus the
   request's `max_tokens` (or `max_completion_tokens`) for the output. The estimate is taken from the
   bucket; when the reply reports its usage, the difference is refunded or charged.
   A request is let through while the token bucket is not in debt, even if its estimate is larger than what
   is left. The bucket may then go below zero and later requests wait until it has refilled. Requiring the
   whole estimate up front was rejected: a request larger than a minute's allowance could never pass.
   Two limits of this approach, accepted for now: many requests sent at the same moment are all admitted while
   the bucket is still above zero, and a reply that reports no usage (an OpenAI stream without
   `include_usage`) is only charged its estimate, so a client that sends no `max_tokens` is undercharged.

4. **Reading usage without touching the reply.** The reply is still relayed byte for byte. A copy of the bytes
   goes to a small reader that finds the usage numbers:
   - OpenAI style, whole reply: `usage.prompt_tokens`, `usage.completion_tokens`,
     `usage.prompt_tokens_details.cached_tokens`.
   - OpenAI style, stream: the final usage chunk, which providers only send when the request asked for it with
     `stream_options.include_usage`. The gateway does not add that option itself, because changing the request
     body would break byte-exact forwarding (ADR 0003).
   - Anthropic style, whole reply: `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_input_tokens`,
     `usage.cache_creation_input_tokens`.
   - Anthropic style, stream: `message_start` carries the input side, `message_delta` the final output count.
   A whole reply is only read if it is at most 4 MiB.
   The gateway does not pass on the client's `accept-encoding`, so providers answer uncompressed and the counts
   can be read. If a provider compresses anyway, its reply is relayed as it is and recorded as an estimate.
   For an Anthropic stream the output count is only trusted from `message_delta`; the count in `message_start` is
   a placeholder.

5. **Every ledger entry says where its numbers came from:** `provider` when the reply reported usage, `estimate`
   when it did not (a stream without a usage chunk, or a reply that broke off). Estimates are never presented
   as measurements.

6. **The ledger is an append-only file of JSON lines.** One line per request: time, key, provider, model,
   status, token counts, the source of the counts, attempts, and whether the request ended at a different
   provider than the first one tried (a failover usually loses the first provider's prompt cache, so the input
   is paid in full again). Lines are written in batches once a second, never on the request path. A database
   was not needed: nothing queries the ledger while the gateway runs, and an append-only file is the easiest
   record to audit. A failed write is reported and retried with the next batch; it never stops the gateway.
   While writes keep failing, up to 100 000 lines are held in memory, then the oldest are dropped and counted.
   The file is opened when the gateway starts, so a path that cannot be written stops it
   at once instead of failing quietly after requests have already been served.

7. **Costs are worked out when reading the ledger, not stored in it.** Prices change; token counts do not. The
   report multiplies counts by a price table (`prices` in the config, dollars per million tokens) using exact
   integer arithmetic, so totals over millions of requests carry no rounding drift.

8. **The billing check.** After a run against the fake provider with injected errors, rate limits and hangs,
   the provider-reported entries in the gateway's ledger must add up to exactly what the fake provider recorded
   for completed replies: same requests, same input tokens, same output tokens.

## Not in M3

- Limits shared across several gateway processes.
- Spending limits in dollars. The ledger makes them possible; they are not built yet.
- Counting tokens of a stream that reports none. That needs the provider's own tokenizer.
