# LLM gateway landscape (researched 2026-12-14)

Purpose: know what already exists so this project measures something nobody has published,
instead of repeating a vendor benchmark. "Read" = page was fetched. "Snippet" = search summary only.
All performance numbers below are the vendors' own claims.

## Existing gateways and their claims

| Gateway | Language | Claim and conditions | Source |
|---|---|---|---|
| Bifrost (Maxim) | Go | 0.99 ms overhead vs LiteLLM 40 ms with a 60 ms mock upstream; under 200 µs at 5,000 RPS on t3.medium/t3.xlarge. No load tool named, streaming not stated. Read. | https://www.getmaxim.ai/bifrost/resources/benchmarks.md |
| LiteLLM | Python + Rust beta | 2026-11-13 rerun, full features, m7i.4xlarge, 150 RPS, 5 min: median/p99 overhead Rust 0.9/1.8 ms, Bifrost 1.2/4.2 ms, Portkey 2.1/5.3 ms, Python 79.3/1587.8 ms. Mock TTFT scripted 200-800 ms. Read. | https://docs.litellm.ai/blog/better-benchmarks |
| agentgateway | Rust | 36,934 vs 3,198 QPS (LiteLLM), p99 1.97 vs 32.2 ms. Fortio, 32 connections, 3 s run, mock upstream. Hardware not stated. Read. | https://agentgateway.dev/blog/2026-06-26-benchmarking-agentgateway-vs-litellm/ |
| Helicone AI Gateway | Rust | README: p95 under 5 ms, about 3,000 RPS. No method. Read. | https://github.com/Helicone/ai-gateway |
| Portkey | TypeScript (inferred) | README: "<1ms latency". No method. Read. | https://github.com/Portkey-AI/gateway |
| TensorZero | Rust | README: "<1ms p99 latency overhead at 10k+ QPS". Method page not read. | https://github.com/tensorzero/tensorzero |
| Kong AI Gateway | Lua/Go | Snippet: 228% faster than Portkey, 859% faster than LiteLLM. | https://konghq.com/blog/engineering/ai-gateway-benchmark-kong-ai-gateway-portkey-litellm |
| Envoy AI Gateway | Go/C++ | Snippet: about 2 ms overhead. | https://tetrate.io/learn/ai/ai-gateway-benchmarks |

Newer entrants seen on Hacker News, not read: Respan (Rust), Langfuse AI Gateway (Rust), GoModel (Go), GoRoute (Go).

## How those benchmarks were run, and the criticism

- Nearly all use a mock upstream with fixed latency and report whatever exceeds that floor.
- Only agentgateway names its load tool. Several posts omit hardware and whether the run streamed.
- LiteLLM's own caveat: single runs without error bars are order-of-magnitude only.
- Maxim's 2026-11-01 rebuttal says the LiteLLM comparison was not like-for-like (logging on for one, off for the other).
  https://www.getmaxim.ai/bifrost/blog/debunking-litellm-rust-benchmarking-part-1 (a competitor, weigh accordingly)
- TrueFoundry's 2026-11-06 guide recommends paired direct-vs-gateway calls, p50/p95/p99, open-loop load,
  and separate cache-miss, exact-hit, semantic-hit and failover scenarios; warns that a buffering gateway inflates TTFT.
  https://www.truefoundry.com/blog/ai-gateway-benchmarks-latency-throughput
- No independent head-to-head was found.

## Semantic caching

- No gateway publishes a false-hit rate for its semantic cache.
- vCache (ICLR 2026, read): https://arxiv.org/html/2502.03771v5
  - Static threshold 0.97 on SemCacheLMArena: 5.2% error at 67% hit rate. At 0.99: 2.5% error at 37% hit rate.
  - vCache at delta 0.02: 0.5% error at 41% hit rate.
  - Releases four labeled benchmarks at https://huggingface.co/vCache (LMArena 60k, Classification 45k, SearchQueries 150k, Combo 27.5k).
- MeanCache (IPDPS 2025): https://arxiv.org/abs/2403.02694 (abstract only).
- Not read, titles only: "Semantic Caches for LLM Web Services Leave Their Error Budget Unspent" (2026-11-03),
  "Similarity Is Not Validity" on cache poisoning (2026-09).

## Public traces and prompt sets

| Dataset | What it gives | Link |
|---|---|---|
| Azure LLM inference 2023 | Timestamps and token counts, no prompt text. CC-BY. | https://github.com/Azure/AzurePublicDataset/blob/master/AzureLLMInferenceDataset2023.md |
| BurstGPT | About 5.3M rows, token counts, no prompt text. CC-BY-4.0. | https://github.com/HPMLL/BurstGPT |
| WildChat | 529k conversations with prompt text. ODC-BY. | https://huggingface.co/datasets/allenai/WildChat |
| LMSYS-Chat-1M | Gated, licence bans redistribution. | https://huggingface.co/datasets/lmsys/lmsys-chat-1m |

Arrival times and sizes come from the traces; prompt text for cache tests comes from the vCache sets or WildChat.

## Load tools that measure TTFT

- GuideLLM (TTFT, inter-token latency, constant/Poisson/sweep): https://github.com/vllm-project/guidellm
- AIPerf (NVIDIA): https://developer.nvidia.com/blog/benchmarking-llm-inference-at-scale-with-aiperf
- k6 needs the xk6-sse extension and a custom metric for TTFT.

## 2026 incidents and what users ask for

- LiteLLM supply-chain compromises: March 2026 (malicious PyPI versions 1.82.7/1.82.8) and October 2026 (v1.107.0).
  https://docs.litellm.ai/blog/security-incident-oct-21-2026
- Hacker News asks (GoModel thread 2026-12-01, LiteLLM thread 2026-10-21, Respan launch 2026-10-20):
  - one binary, one config file
  - show the cost of a lost provider prompt cache after a fallback
  - let me inspect the exact request an agent sent
  - trustworthy cross-provider token accounting; retries distort cost
  - client disconnects must not count as backend failures
  - pin versions, small dependency surface

## What this means for the project

Gaps nobody has filled publicly:
1. A reproducible run: pinned hardware, named load tool, published configs, error bars.
2. Paired direct-vs-gateway measurement on streams, reporting added TTFT, not just total latency.
3. A measured semantic-cache false-hit rate on a labeled public set.
4. A billing invariant: the gateway's ledger reconciles exactly with the provider's after a chaos run.
