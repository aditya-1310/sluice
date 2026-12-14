# PLAN - sluice, an LLM gateway built to be measured

Design, benchmark method and roadmap.

## 1. What this is and why it stands out

A reverse proxy that sits between applications and LLM providers. It adds auth, rate limits, failover,
caching, PII masking and cost accounting. Many of these exist already
(see [docs/research/gateway-landscape.md](docs/research/gateway-landscape.md)).

The differentiator is not the feature list: plenty of gateways exist.
What is rare is one where every claim is measured and reproducible. Four things nobody has published:

1. A reproducible benchmark: pinned hardware, named load tool, published configs, error bars.
2. Added time-to-first-token (TTFT) on streamed responses, measured as paired direct-vs-gateway calls.
3. A semantic-cache false-hit rate on a labeled public dataset.
4. A billing invariant: after a chaos run, the gateway's cost ledger equals the provider's ledger exactly.

## 2. Integrity rules (these outrank every milestone)

1. **No strawman baselines.** v0 is an honest, idiomatic first version. Every percentage is printed next to its absolute numbers
   and an external reference (direct-to-upstream floor, and at least one existing gateway with its config published).
2. **Numbers only from the harness.** README tables are generated from committed files in `results/`. Nobody types a number by hand.
3. **Noise floor first.** Run the same build against itself (A/A). Report a delta only when it is well above the A/A spread.
4. **Failed experiments stay in the log.** An optimization that did nothing is a result.
5. **Never invent or estimate a result.** If a run did not happen, the cell says "not run".
6. **Every experiment gets a write-up** in `docs/experiments/EXP-NN.md`: hypothesis, method, result, verdict.

## 3. Scope

In v1:
- OpenAI-compatible `POST /v1/chat/completions` (streaming and non-streaming), `/v1/embeddings`, `/v1/models`
- Anthropic `POST /v1/messages` as a byte-exact pass-through (no translation between provider formats)
- Virtual API keys, RPM and TPM limits, retries, circuit breaker, fallback, exact and semantic cache, PII masking, cost ledger, metrics

Not in v1: Responses API, tool-call translation across providers, SSO or a multi-tenant UI, clustering, ML guardrails.

## 4. Architecture

Request path, in order:

1. **Parse and limit** - cap body size, read only the JSON fields needed (model, stream flag, messages) without a full decode-encode round trip.
2. **Authenticate** - virtual key looked up by hash, compared in constant time. Upstream provider keys come only from environment variables.
3. **Rate limit** - token bucket per key for requests/min and tokens/min. Tokens are estimated on the way in and reconciled with the provider's `usage` on the way out.
4. **PII mask** - deterministic placeholders (`<EMAIL_1>`), mapping kept in the request context. Deterministic so repeated prompts still hit caches.
5. **Cache lookup** - exact (hash of masked text + model + system prompt + params), then semantic (embedding + vector index, same key scope).
6. **Route and breaker** - pick an upstream; skip ones whose circuit is open.
7. **Upstream call** - connect/first-byte/idle timeouts, retries with a retry budget, fallback only before the first byte reaches the client, optional hedging.
8. **SSE relay** - forward chunks as they arrive, unmask PII across chunk boundaries, tee the stream for cache store and usage.
9. **Account** - batched async write to the usage ledger in integer micro-dollars; metrics; structured logs without bodies.

Provider facts the design must respect:
- Provider prompt caching is a byte-exact prefix match. The Anthropic pass-through must not reorder, re-encode or touch bodies. Masking must be deterministic and stable.
- Thinking blocks and message history must never be altered.
- A refusal arrives as HTTP 200 with `stop_reason: "refusal"`. It is not an error and must not be retried blindly.
- `usage` includes `cache_read_input_tokens` and `cache_creation_input_tokens`; the ledger prices them separately.
- A fallback to another provider loses the first provider's prompt cache. The ledger records that cost so it is visible (a gap users asked for).
- A client disconnect is not an upstream failure and must not trip the breaker.

Operational surface: one process, one config file, hot reload by swapping one config reference, `/healthz`, Prometheus metrics,
profiling hooks on a localhost-only admin port, header allowlist, no body logging by default.

## 5. Toolchain

| Item | Choice | Note |
|---|---|---|
| Language | TypeScript on Node.js 24 | Node 24 runs `.ts` files directly (type stripping), so there is no build step. Only erasable TypeScript syntax is used: no enums, no parameter properties. |
| Type checking | `tsc --noEmit`, strict mode | `typescript` and `@types/node` are dev dependencies. |
| Tests | built-in `node:test` and `node:assert` | No test framework dependency. |
| Format and lint | Biome | One dev dependency for both. |
| Runtime dependencies | none unless justified | Node's standard library first. Each package gets a line in `docs/dependencies.md` saying why. |
| Benchmarks | WSL2 Ubuntu-22.04 | Linux gives finer timers, `taskset` for CPU pinning and `perf`. Windows is for editing and unit tests. |
| Profiling | `node --cpu-prof`, `--heap-prof`, `perf_hooks` event-loop delay | Built in. |
| Embeddings | local model through Python `fastembed`, served over HTTP | $0, no GPU needed. Decided again in M4. |
| Comparison targets | Docker | Only for the comparison runs; plain processes otherwise, because of 8 GB RAM. |
| CI | GitHub Actions | type check, Biome, tests, `npm audit`, an end-to-end smoke test. |

What Node changes compared with a threaded language, and how the plan handles it:
- JavaScript runs on one thread. The gateway scales across cores with worker processes (`node:cluster`), which becomes an experiment in M6.
- The load generator is also one thread. If it falls behind, its numbers are wrong. Every result therefore records the scheduling lag
  and the event-loop delay of the load generator itself, and a run where those are high is rejected.
- There is no data-race detector and little need for one. Concurrency bugs here are ordering bugs across `await` points; tests cover those.

## 6. Repository layout (target)

```
src/bin/           entry points: sluice (gateway), mockllm, loadgen, report
src/mockllm/       deterministic fake provider with fault injection and its own usage ledger
src/loadgen/       open-loop load generator that measures TTFT and total latency
src/stats/ sse/ envinfo/   shared helpers
src/gateway/       proxy, auth, ratelimit, cache, vector, pii, breaker, ledger, config, metrics (from M1)
src/**/*.test.ts   tests live next to the code they test
bench/scenarios/   one JSON file per benchmark scenario
bench/             run scripts
results/           committed result files, one folder per tagged run, with environment capture
docs/experiments/  EXP-NN.md, one write-up per experiment
docs/explainers/   animated HTML explainers, one per subsystem
docs/adr/          short decision records
```

## 7. Benchmark method

- **Paired measurement.** Every scenario runs twice: loadgen -> mock, and loadgen -> gateway -> mock. Overhead is the difference.
- **Open-loop load.** Requests are sent on a fixed or Poisson schedule regardless of responses, which avoids coordinated omission.
- **Streaming.** TTFT and total latency are recorded separately, every sample kept, percentiles computed exactly. The mock's TTFT and token rate are scripted.
- **Cross-check.** loadgen's non-streaming numbers are validated against an established tool (autocannon or oha); streaming against GuideLLM if feasible.
- **Isolation.** CPU pinning in WSL2, loadgen, gateway and mock as separate processes on separate cores, nothing else running, at least 5 repeats, report median and spread.
- **Environment capture.** CPU, RAM, kernel, Node version, commit hash and config are saved with every result.
- **Arrival patterns** from BurstGPT or the Azure LLM trace. **Prompt text** from the vCache benchmark sets or WildChat.
- **Publication run.** Headline numbers are repeated once on a small cloud VM (optional).

Claims the harness will produce:

| Claim | Scenario |
|---|---|
| Added latency p50/p99, and added TTFT on streams | pass-through, cache miss |
| Max sustainable RPS at a stated p99 | step load |
| Success rate and p99 under injected 5xx, 429, latency spikes and mid-stream hangs, with and without the breaker | chaos |
| Cost saved by caching on a replayed trace at a stated repeat ratio | exact and semantic cache |
| Semantic cache false-hit rate vs hit rate, threshold sweep | offline eval on the vCache sets |
| PII precision and recall | labeled set |
| Ledger reconciles exactly with the mock's ledger after chaos | billing invariant |
| Overhead vs LiteLLM, Portkey (also TypeScript) and one Go or Rust gateway, configs published | comparison |

## 8. Milestones

Every milestone follows the same loop: write the tests -> implement until they pass -> measure -> review -> merge -> tag.
Each ends with a results file and an animated explainer.

### M0 - Foundations and the measuring instruments
- Node project: `package.json`, strict `tsconfig.json`, Biome, CI, one `npm run check` command. Node 24 inside WSL2.
- `mockllm`: scripted TTFT and token rate, fault profiles, usage ledger, deterministic by seed and request id.
- `loadgen`: open-loop, TTFT + total latency from the intended send time, exact percentiles, self-monitoring, JSON results.
- Report tool and environment capture.
- **Done when:** mock and loadgen have tests; loadgen agrees with autocannon or oha within a stated tolerance on a non-streaming run; an A/A run produces the noise floor and it is committed.

### M1 - Honest v0 proxy and baseline
- Pass-through for both API surfaces, streaming included, virtual-key auth, config file.
- **Verifiers first:** golden tests that the Anthropic path is byte-identical in and out; SSE relay tests with awkward chunk boundaries; auth tests.
- **Done when:** verifiers pass on Windows and Linux; baseline overhead and TTFT numbers are committed as `results/v0`.

### M2 - Resilience
- Timeouts, retry budget, circuit breaker, pre-first-byte fallback, client-disconnect handling.
- **Verifiers first:** table-driven breaker state tests; chaos scenarios with expected success-rate bounds; a test that a disconnect does not open the breaker.
- **Done when:** chaos results with and without the breaker are committed.

### M3 - Rate limiting and the cost ledger
- Token buckets for RPM and TPM, estimate-then-reconcile, micro-dollar ledger with cache-token pricing and fallback cache-loss cost.
- **Verifiers first:** property tests for the bucket; the billing-invariant test against the mock's ledger.
- **Done when:** the invariant holds after a chaos run; limiter microbenchmarks are committed (ledger storage: built-in `node:sqlite`, decided in M3).

### M4 - Caching
- Exact cache, then semantic cache with a brute-force vector scan.
- Offline evaluation: hit rate vs false-hit rate across thresholds on the vCache sets (subset sized for 8 GB RAM, memory-mapped embeddings).
- **Verifiers first:** cache-key scope tests (different model or system prompt never shares an entry); eval script with a fixed seed.
- **Done when:** the threshold curve and the cost-saving replay are committed, with the false-hit rate stated next to every saving.

### M5 - PII masking
- Regex and checksum detectors (email, phone, card with Luhn, common ID formats), deterministic placeholders, streaming-safe unmasking.
- **Verifiers first:** fuzz test that mask-then-unmask is the identity; chunk-boundary tests; precision/recall on a labeled set.
- **Done when:** precision/recall and the added latency of masking are committed.

### M6 - Optimization journal
One experiment at a time, each with a hypothesis, a profile, a change, a before/after comparison with repeats and a verdict. Candidates:
outbound connection pooling and keep-alive settings, reading only the needed JSON fields instead of `JSON.parse` on the whole body,
stream relay strategy and backpressure (pipe vs manual chunk handling), staying in `Buffer` instead of converting to strings,
hash choice for cache keys, vector scan (plain arrays -> `Float32Array` normalized dot -> one flat typed array -> int8 -> from-scratch HNSW with recall vs latency),
batched ledger writes, garbage-collector settings, scaling across cores with worker processes, hedged requests.
- **Done when:** at least six experiments are written up, including at least one that failed. HNSW is the flagship stretch.

### M7 - Comparison and publication
- Comparison runs against LiteLLM, Portkey and one Go or Rust gateway, configs published. Optional cloud publication run.
- README generated from results, design doc, write-up.

## 9. Risks

| Risk | Mitigation |
|---|---|
| 8 GB RAM distorts or limits runs | Native binaries, moderate dataset subsets, memory-mapped embeddings, optional cloud publication run |
| Laptop noise makes small deltas meaningless | A/A noise floor, pinned cores, repeats, report only deltas well above noise |
| Scope creep | Section 3 non-goals; a new feature needs an ADR |
| Benchmark looks like a vendor benchmark | Integrity rules, published configs, external references next to every percentage |
| A malicious dependency | Exact-pinned versions with a lockfile, `npm audit`, justified dependency list |
| The single-threaded load generator falls behind and reports wrong latencies | Record its scheduling lag and event-loop delay in every result; reject runs where they are high; split it across processes if needed |
