# ADR 0006: exact and semantic caching

Date: 2026-12-14. Status: accepted.

A cache hit costs nothing and returns in a millisecond. A wrong hit returns someone else's answer to a different
question. M4 builds both kinds of cache, and the measurement that decides whether the semantic one is worth it.

## Decisions

1. **Off unless configured, and a client can always opt out.** `cache.exact` and `cache.semantic` are enabled
   in the config. A request with `x-sluice-cache: off` neither reads nor fills the cache. Every reply, errors
   included, says what
   happened in `x-sluice-cache`: `hit`, `semantic-hit`, `miss` or `off`.

2. **Never shared between client keys.** Every cache key includes the client key's id. Sharing would let one
   customer receive an answer written for another customer's prompt. Savings across keys are not worth that.

3. **Exact cache: same key, same path and query, same provider headers, same request bytes.** The cache key is the
   SHA-256 of those. Provider headers are the ones that change what the provider does (`anthropic-version`,
   `anthropic-beta`, `openai-beta`, `openai-organization`, `openai-project`). No
   normalisation of the JSON: a request that differs by a space is a different request, which keeps the exact
   cache impossible to fool.

4. **What is stored.** Only replies that arrived in full with status 200, no content encoding and reported token
   usage (a 200 stream can still carry an error event; a reported usage count shows it completed properly), up to
   `maxEntryBytes` (default 1 MiB). The stored bytes and content type are replayed unchanged, so a cached stream
   is replayed as the same stream. Errors, broken-off replies and anything the client opted out of are never stored.

5. **Bounded by size and age.** Least recently used entries are evicted once the cache holds `maxBytes` (default
   64 MiB); entries older than `ttlMs` (default 1 hour) are never served.

6. **Semantic cache: similar question, same everything else.** The request is split into the conversation (the
   user and assistant messages) and everything else: model, temperature, tools, max_tokens, stream, and the system
   prompt (OpenAI's `system` messages, Anthropic's `system` field). Everything else must match exactly: it goes,
   with the client key and path, into a scope hash. A system prompt decides how the model behaves, so two requests
   with different system prompts are never treated as the same question, however similar the conversation. Within a scope, the conversation text is embedded and compared by cosine similarity with what is
   stored. A stored reply is served when the similarity is at least `threshold` (default 0.95).

7. **Embeddings come from an OpenAI-style `/v1/embeddings` endpoint** named in the config, so any provider or a
   local embedding server can supply them. Embedding adds a round trip to every request that reaches the
   semantic cache; that cost is part of the measurement. If the embedding call fails, the request simply skips
   the semantic cache.

8. **Brute-force search first.** Vectors are normalised once when stored (one `Float32Array` each, at most
   10 000 per scope, oldest overwritten), so a lookup is a single pass of dot products. Packing them into one flat
   array is a separate optimisation experiment. An approximate index (HNSW) is an optimisation experiment for later,
   to be measured against this baseline for both speed and recall.

9. **Billing.** A hit is written to the ledger with source `cache` and the token counts of the reply that was
   stored, so the report can show what the hit saved. A hit uses a request from the key's `rpm` but no tokens.

## The measurement that decides the threshold

`src/bin/cache-eval.ts` takes labelled pairs of prompts (duplicate or not), embeds both sides with the same
endpoint the gateway uses, and for each threshold reports how many pairs the cache would treat as the same
question (hit rate) and how many of those were really different questions (false-hit rate). A saving is only
quoted next to the false-hit rate at the threshold that produced it.

## Not in M4

- Sharing the cache between gateway processes.
- Caching replies that the provider marks as uncacheable, or honouring client `Cache-Control`. The opt-out header
  covers the need for now.

## Changes after review

- **Only the last user message is compared.** Everything before it in the conversation is part of the scope and must
  match exactly. Embedding a whole long conversation let a different final question still clear the threshold.
- **Requests with anything but text are never compared:** images, files, audio, tool calls and tool results. Their
  content cannot be compared as text, and treating two different tool results as the same is a wrong answer.
  Questions over 8,000 characters are not compared either.
- **The semantic cache holds at most `cache.maxVectors` vectors (default 20,000) across all scopes.** Whole scopes are
  dropped, least recently used first. Memory is about `maxVectors x dimensions x 4` bytes.
- **A failing embeddings endpoint is left alone for 30 s after three failures in a row**, its call times out after 2 s,
  and its reply is read only up to 1 MiB. Embedding calls are not counted against the key's rate limits.
- **An exact hit only needs the key's request allowance, not tokens,** so a key that has used up its tokens for the
  minute still gets answers it already paid for.
- A vector whose stored reply has expired or been evicted is skipped during search.
