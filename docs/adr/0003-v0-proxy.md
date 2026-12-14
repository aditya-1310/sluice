# ADR 0003: the v0 proxy

Date: 2026-12-14. Status: accepted.

M1 builds the first gateway. It must be an honest baseline: what a competent developer would write first,
with no tricks to make it slow and none to make it fast. Later improvements are measured against it.

## Decisions

1. **The gateway never parses or rewrites a body in v0.** The request body is read into memory as bytes and
   sent upstream as the same bytes; the response is piped back as it arrives. Byte-exact forwarding is what
   keeps provider-side prompt caching working, and a test checks it with bodies that a JSON round trip would change.

2. **The request body is buffered, not streamed through.** LLM request bodies are small JSON documents, and
   every later feature (routing by model, masking, caching, retries) needs the whole body. A size limit
   (`maxBodyBytes`, default 10 MiB) protects memory.

3. **Two surfaces, chosen by path.** `/v1/chat/completions`, `/v1/embeddings` and `/v1/models` go to the
   "openai" upstream; `/v1/messages` and `/v1/messages/count_tokens` go to the "anthropic" upstream.
   Nothing is translated between them.

4. **Virtual keys.** Clients authenticate with a gateway key, sent the way their SDK already sends keys:
   `Authorization: Bearer ...` or `x-api-key: ...`. The config stores only the SHA-256 of each key.
   The gateway hashes the presented key and looks the hash up. Because only hashes are compared, response
   timing reveals nothing about a real key; a constant-time comparison is still used as a second guard.

5. **Provider keys come only from environment variables** named in the config (`apiKeyEnv`). The client's
   virtual key is never forwarded. If the variable is unset, no credential is sent (that is how the fake
   provider is used).

6. **Request headers are an allowlist; response headers are passed through except hop-by-hop ones.**
   Forwarded: content type, accept, user-agent, `x-request-id`, `idempotency-key`, the
   `anthropic-*` and `openai-*` version and beta headers, and the SDKs' `x-stainless-*` headers.
   Anything else from the client (cookies, forwarding headers) is dropped.
   (`accept-encoding` was forwarded in the first version; since M3 it is not, so replies arrive uncompressed
   and their token usage can be read. See ADR 0005.)

7. **Errors the gateway itself produces use the shape of the surface they occur on**, so client SDKs can
   read them: OpenAI-style on the openai paths, Anthropic-style on the anthropic paths.

8. **One access-log line per request, as JSON, never containing bodies or keys.** It is on by default
   because a real deployment would have it. Its cost is part of v0's measured overhead and a candidate
   for a later experiment.

## Deliberately not in M1

- Timeouts, retries, circuit breaking, fallback (M2).
- Reading `usage`, rate limits, cost (M3). Caching (M4). Masking (M5).
- Metrics endpoint, config hot reload, admin port.
- An Anthropic-style endpoint in the fake provider. The pass-through code is the same for both surfaces, so
  the byte-exact tests use a recording upstream instead, and the M1 baseline is measured on the chat completions surface.

## Known limits of v0, found in review and left for M2

These are real, and they are the same problem: v0 has no limits in time or in number.

- **No cap on connections.** Neither the gateway's own server nor its connection pools to providers limit how
  many connections are open, and with no timeouts a stalled provider holds each one indefinitely. One
  authenticated client could therefore tie up sockets without bound. M2 adds timeouts and pool limits together,
  because a pool limit without timeouts just turns a stall into a queue.
- **No retry when a reused connection turns out to be dead.** If a provider closes an idle keep-alive connection
  at the moment the gateway reuses it, that request fails with a 502. The fake provider keeps idle connections
  for ten minutes, so the benchmarks do not hit this; real providers may. M2's retry policy covers it.

## Consequences

- If the upstream never answers, v0 waits forever. That is M2's first job.
- The gateway holds each request body in memory until the upstream has it.
