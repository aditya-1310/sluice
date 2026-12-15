# sluice

[![ci](https://github.com/aditya-1310/sluice/actions/workflows/ci.yml/badge.svg)](https://github.com/aditya-1310/sluice/actions/workflows/ci.yml)
![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933)
![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-0f172a)

A zero-dependency gateway between your app and LLM APIs: rate limits, PII masking, response caching, and
automatic failover, with every claim backed by benchmarks. Built on Node.js 24 standard libraries for
OpenAI-compatible (OpenAI, Groq, Gemini) and Anthropic endpoints.

[Architecture](#architecture) · [Quick start](#quick-start) · [API surface](#api-surface) · [Deploying](#deploying-docker--render) · [Results](#results) · [Optimization journal](#optimization-journal) · [Design records](#design-records)

---

## Why this exists

Plenty of LLM gateways exist ([docs/research/gateway-landscape.md](docs/research/gateway-landscape.md)). Most
publish a single latency figure without hardware, load generator, streaming first-token timing, or error bars,
and none publish a semantic-cache false-hit rate next to their cost-saving claims.

`sluice` pairs a zero-dependency gateway with its own measuring instruments:

- **Paired open-loop harness:** every scenario runs straight against a deterministic fake provider (`mockllm`)
  and through the gateway in alternating pairs, recording added time to first token (TTFT) and total latency
  from the intended send timestamp rather than closed-loop completion.
- **Noise floor before comparisons:** identical A/A runs establish how much numbers move when nothing changes,
  and an independent cross-check validates `loadgen` against `autocannon`.
- **False-hit curves next to cache savings:** semantic-cache thresholds are evaluated on labelled public
  question pairs so hit rate is never quoted without its wrong-answer rate.
- **Exact billing reconciliation:** usage is recorded in integer micro-dollars (pricing prompt, completion,
  cache-read and cache-write tokens separately) and checked against the provider's own ledger under injected
  5xx errors, 429 rate limits, latency spikes and mid-stream hangs.

---

## Architecture

```mermaid
flowchart LR
  Client(["Client SDK"]) --> Auth["1. Parse & SHA-256 Auth"]
  Auth --> Limit["2. RPM / TPM Token Buckets"]
  Limit --> PII["3. Deterministic PII Mask"]
  PII --> Cache{"4. Exact & Semantic Cache"}
  Cache -- "hit" --> Client
  Cache -- "miss" --> Route["5. Breaker & Retry Budget"]
  Route --> Provider(["OpenAI / Groq / Gemini / Anthropic"])
  Provider -- "SSE / JSON" --> Unmask["6. Stream Unmask & Usage Tee"]
  Unmask --> Client
  Unmask -. "settle & batch write" .-> Ledger[("Micro-dollar Ledger")]
```

Key properties of the request path ([docs/explainers/request-path.html](docs/explainers/request-path.html)):

1. **Byte-exact forwarding by default:** unmasked requests pass through without JSON re-serialisation so
   upstream provider prompt prefixes stay byte-identical ([ADR 0003](docs/adr/0003-v0-proxy.md)).
2. **Hashed virtual keys:** configs hold only SHA-256 digests (`keygen.ts`); upstream provider keys live only
   in environment variables and never appear in logs or client replies.
3. **Pre-first-byte resilience:** connect, first-byte and idle timeouts, budgeted retries, circuit breakers and
   ordered provider failover act only before the first response byte is sent to the client; client disconnects
   do not trip upstream breakers ([ADR 0004](docs/adr/0004-resilience.md)).
4. **Estimate-then-settle limits:** per-key RPM and TPM buckets reserve an input/output token estimate on
   admission and reconcile against the provider's reported `usage` when the stream or JSON reply finishes
   ([ADR 0005](docs/adr/0005-limits-and-ledger.md)).
5. **Key-scoped exact and semantic caching:** cache entries are isolated per virtual key, system prompt, model,
   parameters and provider headers, with `x-sluice-cache: off` per-request opt-out
   ([ADR 0006](docs/adr/0006-cache.md)).
6. **Streaming-safe PII masking:** rule-based detectors (`email`, `phone`, Luhn-checked `card`, US `ssn`, IPv4
   `ip`) assign deterministic placeholders (`<EMAIL_1>`) and hold back split `<EMA` / `IL_1>` prefixes across
   SSE chunk boundaries on the way back; masked requests bypass the cache ([ADR 0007](docs/adr/0007-pii-masking.md)).

---

## Quick start

Requires **Node.js 24+** (native TypeScript execution; no build step and zero runtime packages).

```bash
npm ci                                            # dev tools only: TypeScript, Biome, autocannon
npm run check                                     # typecheck, lint, test suite, README table check
```

Start the gateway locally with a config file:

```bash
node src/bin/keygen.ts --id my-app                # prints the client key once + its SHA-256 config entry
cp sluice.example.json sluice.json                # paste the key entry under "keys"
OPENAI_API_KEY=... node src/bin/sluice.ts --config sluice.json
```

Point any OpenAI or Anthropic SDK at the gateway by changing `baseURL` and passing the virtual client key:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8080/v1",
  apiKey: process.env.SLUICE_CLIENT_KEY,
});

const reply = await client.chat.completions.create({
  model: "openai/gpt-oss-20b",
  messages: [{ role: "user", content: "Summarise retry budgets in two sentences." }],
});
```

---

## API surface

| Method & Path | Surface | Upstream Auth Header Injected | Notes |
| --- | --- | --- | --- |
| `POST /v1/chat/completions` | `openai` | `Authorization: Bearer <key>` | JSON and `stream: true` SSE; compatible with OpenAI, Groq and Gemini endpoints |
| `POST /v1/embeddings` | `openai` | `Authorization: Bearer <key>` | JSON pass-through with PII input masking when enabled |
| `GET /v1/models` | `openai` | `Authorization: Bearer <key>` | Lists models from the active OpenAI-compatible upstream |
| `POST /v1/messages` | `anthropic` | `x-api-key: <key>` | Byte-exact JSON and SSE pass-through (`anthropic-version` / `anthropic-beta` preserved) |
| `POST /v1/messages/count_tokens` | `anthropic` | `x-api-key: <key>` | Token-counting pass-through |
| `GET /healthz` | gateway | none | Unauthenticated readiness check (`{"status":"ok"}`) |

Client headers recognised by `sluice`:

- `Authorization: Bearer <virtual-key>` or `x-api-key: <virtual-key>`: authenticates against `keys[].sha256`.
- `x-sluice-cache: off`: skips reading and writing the cache for that request. Every reply carries
  `x-sluice-cache` (`hit`, `semantic-hit`, `miss` or `off`).
- `x-request-id`: forwarded upstream and recorded in structured JSON access logs and `usage.jsonl`.

---

## Deploying (Docker / Render)

[Dockerfile](Dockerfile) and [render.yaml](render.yaml) run [src/bin/sluice-env.ts](src/bin/sluice-env.ts) on
`node:24-alpine` as an unprivileged user with zero external packages. Set `SLUICE_CLIENT_KEY` (or
`SLUICE_CLIENT_KEY_SHA256`) and one or more provider keys (`GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`); when multiple OpenAI-compatible keys are set they form an automatic failover chain, and
when no provider key is set at all a local `mockllm` fallback answers requests until a live key is added.
With only `ANTHROPIC_API_KEY`, the OpenAI surface goes to `api.openai.com` and is refused there, rather than
served by the mock. To use a JSON config instead, set `SLUICE_CONFIG`; `PORT` then changes only its port, so the
file must set `listen.host` to `0.0.0.0` to be reachable from outside the container.

```bash
docker build -t sluice .
docker run -p 8080:8080 \
  -e SLUICE_CLIENT_KEY=change-me \
  -e GROQ_API_KEY=... \
  -e GEMINI_API_KEY=... \
  sluice
```

---

## Repository layout

```text
src/
├── bin/          CLI entrypoints: sluice, sluice-env, keygen, mockllm, loadgen, report, cache-eval, pii-eval, readme
├── gateway/      HTTP proxy, SHA-256 auth, token-bucket limiter, breaker, retry budget, cache, PII masker, ledger
├── mockllm/      Deterministic fake LLM provider with scripted TTFT, token rate, fault injection and ledger
├── loadgen/      Open-loop load generator recording intended-send TTFT, total latency and self-monitoring lag
├── report/       Summary, noise floor, paired overhead, autocannon cross-check, Mann-Whitney compare, usage cost
├── sse/          Streaming chunk-boundary SSE parser
├── stats/        Exact nearest-rank percentiles and seeded PRNG
└── envinfo/      Hardware, kernel, Node/V8, CPU affinity and git-cleanliness capture
bench/            Benchmark scenarios, fault profiles, micro-benchmarks, public-data eval scripts and runners
results/          Raw committed benchmark outputs and provenance files
docs/             ADRs (0001-0008), optimization journal (EXP-01..06), animated HTML explainers and landscape notes
```

---

## Results

Machine for every run: Intel Core i7-10870H (8 cores), WSL2 Ubuntu 22.04 (kernel 5.15), Node 24.22.1; the fake
provider, the gateway and the load generator each pinned to its own core. Each result file records the exact
environment and commit. Numbers from a laptop compare only with numbers from the same laptop; the point of the
tables is the method and the relative size of things, and anyone can rerun them
([docs/benchmarking.md](docs/benchmarking.md)).

<!-- results:start -->

_Generated by `node src/bin/readme.ts` from the files in `results/`. Do not edit by hand._

### Noise floor: the same setup measured against itself

Five identical runs straight at the fake provider. The spread is the largest difference between them; a later difference smaller than this is not a finding.

Noise floor for "aa-stream": 5 runs, 200 rps for 30 s each, 0 failed requests in total.

| metric | median ms | min ms | max ms | spread |
| --- | --- | --- | --- | --- |
| ttft p50 | 50.81 | 50.66 | 51.69 | 2.0% |
| ttft p99 | 53.08 | 52.96 | 57.63 | 8.8% |
| total p50 | 146.58 | 145.85 | 147.04 | 0.8% |
| total p99 | 148.29 | 148.05 | 153.07 | 3.4% |
| sched lag p99 | 0.27 | 0.26 | 0.91 | 238.8% |

Source: [noise-floor/20261214T091630Z-360-aa-stream/noise-floor.md](results/noise-floor/20261214T091630Z-360-aa-stream/noise-floor.md)

### Noise floor without streaming

The same, for whole (non-streamed) replies.

Noise floor for "aa-nonstream": 5 runs, 200 rps for 30 s each, 0 failed requests in total.

| metric | median ms | min ms | max ms | spread |
| --- | --- | --- | --- | --- |
| ttft p50 | 145.76 | 145.69 | 146.47 | 0.5% |
| ttft p99 | 147.55 | 147.40 | 148.31 | 0.6% |
| total p50 | 145.82 | 145.75 | 146.52 | 0.5% |
| total p99 | 147.76 | 147.56 | 148.57 | 0.7% |
| sched lag p99 | 0.14 | 0.12 | 0.18 | 43.3% |

Source: [noise-floor/20261214T091937Z-469-aa-nonstream/noise-floor.md](results/noise-floor/20261214T091937Z-469-aa-nonstream/noise-floor.md)

### Cross-check of the load generator against autocannon

Both tools time the same requests one at a time ([ADR 0002](docs/adr/0002-cross-check-method.md)).

Cross-check on "cross-check": loadgen measured 300 requests at 5 rps, autocannon 408 one after another.

| metric | loadgen ms | autocannon ms | difference ms | allowed ms | verdict |
| --- | --- | --- | --- | --- | --- |
| total p50 | 147.40 | 146 | 1.40 | 2 | agree |
| total p90 | 148.99 | 147 | 1.99 | 5 | agree |
| total p99 | 152.53 | 150 | 2.53 | - | not judged |

Source: [cross-check/20261214T092247Z-586-cross-check/cross-check.md](results/cross-check/20261214T092247Z-586-cross-check/cross-check.md)

### Gateway overhead, streamed replies

Five pairs: the scenario sent straight to the fake provider, then through the gateway. The added milliseconds are the difference within each pair. TTFT is the time to the first token.

Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 51.64 | 52.28 | 0.63 | 0.62 | 1.22 |
| ttft p99 | 53.57 | 57.64 | 3.30 | 2.10 | 5.58 |
| total p50 | 146.80 | 147.37 | 0.62 | 0.57 | 1.13 |
| total p99 | 148.66 | 152.38 | 3.42 | 1.90 | 4.85 |

Source: [m5/20261214T092454Z-671-aa-stream/overhead.md](results/m5/20261214T092454Z-671-aa-stream/overhead.md)

### Gateway overhead, whole replies

The same, without streaming.

Gateway overhead on "aa-nonstream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 146.58 | 147.00 | 0.51 | 0.31 | 0.58 |
| ttft p99 | 147.60 | 150.33 | 2.79 | 2.62 | 3.10 |
| total p50 | 146.62 | 147.08 | 0.54 | 0.34 | 0.60 |
| total p99 | 147.79 | 150.99 | 3.10 | 2.98 | 3.36 |

Source: [m5/20261214T093108Z-880-aa-nonstream/overhead.md](results/m5/20261214T093108Z-880-aa-nonstream/overhead.md)

### Overhead of the first version (v0), streamed

The honest first version, a plain pass-through, for reference.

Gateway overhead on "aa-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 51.01 | 51.87 | 0.75 | 0.29 | 1.26 |
| ttft p99 | 53.56 | 57.75 | 3.97 | 2.20 | 12.22 |
| total p50 | 146.37 | 146.91 | 0.54 | -0.08 | 1.37 |
| total p99 | 148.71 | 152.43 | 2.98 | 1.71 | 11.08 |

Source: [v0/20261214T094526Z-1636-aa-stream/overhead.md](results/v0/20261214T094526Z-1636-aa-stream/overhead.md)

### Compared with Bifrost (Go): sluice, streamed

sluice and Bifrost measured in the same session with the same scenario, fake provider and CPU pinning ([ADR 0008](docs/adr/0008-comparison-and-eval.md)). sluice runs with virtual-key auth and its access log enabled; Bifrost runs with logging, stores and inference auth disabled, the closest it comes to a pass-through. Both configs are saved in their run folders.

Gateway overhead on "compare-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.66 | 51.85 | 1.25 | -0.24 | 1.73 |
| ttft p99 | 53.04 | 54.56 | 1.50 | 1.16 | 5.68 |
| total p50 | 145.80 | 146.65 | 0.78 | -0.64 | 1.77 |
| total p99 | 148.45 | 149.65 | 1.34 | 1.01 | 4.52 |

Source: [m7-sluice/20261214T114213Z-1512-compare-stream/overhead.md](results/m7-sluice/20261214T114213Z-1512-compare-stream/overhead.md)

### Compared with Bifrost (Go): Bifrost, streamed

Bifrost on the same scenario.

Gateway overhead on "compare-stream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 50.77 | 52.13 | 1.23 | 0.40 | 2.26 |
| ttft p99 | 53.04 | 54.79 | 1.81 | 1.04 | 6.01 |
| total p50 | 146.79 | 147.84 | 1.23 | 0.15 | 2.14 |
| total p99 | 148.28 | 149.98 | 1.74 | 1.13 | 6.00 |

Source: [m7-bifrost/20261214T114827Z-1724-compare-stream/overhead.md](results/m7-bifrost/20261214T114827Z-1724-compare-stream/overhead.md)

### Compared with Bifrost (Go): sluice, whole replies

Without streaming.

Gateway overhead on "compare-nonstream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 145.72 | 146.29 | 0.56 | -0.18 | 0.69 |
| ttft p99 | 147.45 | 149.40 | 1.98 | 1.49 | 2.21 |
| total p50 | 145.78 | 146.38 | 0.57 | -0.13 | 0.73 |
| total p99 | 147.65 | 149.93 | 1.93 | 1.48 | 2.51 |

Source: [m7-sluice/20261214T115446Z-2019-compare-nonstream/overhead.md](results/m7-sluice/20261214T115446Z-2019-compare-nonstream/overhead.md)

### Compared with Bifrost (Go): Bifrost, whole replies

Without streaming.

Gateway overhead on "compare-nonstream": 5 pairs, 200 rps for 30 s per run, 6000 requests per run.

| metric | direct ms | via gateway ms | added ms (median) | added min | added max |
| --- | --- | --- | --- | --- | --- |
| ttft p50 | 145.63 | 146.68 | 0.92 | 0.00 | 1.94 |
| ttft p99 | 147.34 | 148.80 | 1.50 | 1.24 | 1.68 |
| total p50 | 145.68 | 146.76 | 0.93 | 0.01 | 1.96 |
| total p99 | 147.54 | 148.93 | 1.47 | 1.17 | 1.66 |

Source: [m7-bifrost/20261214T120100Z-2228-compare-nonstream/overhead.md](results/m7-bifrost/20261214T120100Z-2228-compare-nonstream/overhead.md)

### Failing provider: retries and fallback

A primary that errors, rate-limits, stalls and breaks streams at random, and a healthy backup. The last column is the extra load the settings put on providers.

Flaky primary: "chaos-stream" at 50 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| no retries (v0 behaviour) | 83.90% | 147.35 | 3148.34 | http_429 130, http_5xx 294, stream_truncated 59 | 1.00 |
| retries, primary only | 97.00% | 147.55 | 1260.36 | http_429 5, http_5xx 11, stream_truncated 74 | 1.24 |
| retries + backup provider | 98.03% | 147.61 | 1178.58 | stream_truncated 59 | 1.20 |

Source: [m2/20261214T093723Z-1090-chaos/flaky.md](results/m2/20261214T093723Z-1090-chaos/flaky.md)

### Dead provider: the circuit breaker

Every request to the primary stalls for 20 s.

Dead primary: "chaos-stream" at 50 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| backup, no circuit breaker | 100.00% | 1177.90 | 1184.47 | none | 2.00 |
| backup + circuit breaker | 100.00% | 177.25 | 180.58 | none | 1.02 |

Source: [m2/20261214T093723Z-1090-chaos/dead.md](results/m2/20261214T093723Z-1090-chaos/dead.md)

### Exact cache on repeated traffic

Prompts drawn from a pool of 2,000, so a known share repeats; with and without the exact cache.

Exact cache: "cache-replay" at 100 rps for 60 s per setting.

| setting | succeeded | total p50 ms | total p99 ms | failures | provider requests per client request |
| --- | --- | --- | --- | --- | --- |
| no cache | 100.00% | 147.17 | 151.20 | none | 1.00 |
| exact cache | 100.00% | 0.72 | 148.94 | none | 0.30 |

6549 requests in the ledger.

| key | requests | input tokens | cached input | cache writes | output tokens | cost $ |
| --- | --- | --- | --- | --- | --- | --- |
| bench | 1942 | 100984 | 0 | 0 | 38840 | 0.640860 |

- 0 with estimated token counts (the reply reported no usage); their tokens and cost are estimates.
- 0 with no price for their model; their tokens are counted, their cost is not.
- 0 ended at a different provider than the one tried first, which usually means paying for input the first provider had cached.
- 4607 answered from the gateway's cache, not billed and not in the table; at list prices they would have cost $1.520310.

Source: [m4/20261214T094309Z-1471-cache/cache.md](results/m4/20261214T094309Z-1471-cache/cache.md)

### Semantic cache: hit rate against wrong answers

Labelled question pairs (Quora Question Pairs, a fixed sample) through a local embedding model. A false hit is a pair served from the cache that was really two different questions. Any semantic-cache saving must be read with the false-hit rate at its threshold.

5000 labelled pairs, 1835 of them real duplicates.

| threshold | hits | hit rate | false hits | false-hit rate | duplicates missed |
| --- | --- | --- | --- | --- | --- |
| 0.800 | 2848 | 56.96% | 1121 | 39.36% | 108 |
| 0.850 | 2206 | 44.12% | 732 | 33.18% | 361 |
| 0.880 | 1747 | 34.94% | 495 | 28.33% | 583 |
| 0.900 | 1393 | 27.86% | 343 | 24.62% | 785 |
| 0.920 | 1052 | 21.04% | 201 | 19.11% | 984 |
| 0.940 | 754 | 15.08% | 115 | 15.25% | 1196 |
| 0.950 | 586 | 11.72% | 82 | 13.99% | 1331 |
| 0.960 | 463 | 9.26% | 58 | 12.53% | 1430 |
| 0.970 | 335 | 6.70% | 31 | 9.25% | 1531 |
| 0.980 | 224 | 4.48% | 15 | 6.70% | 1626 |
| 0.990 | 121 | 2.42% | 8 | 6.61% | 1722 |

Source: [cache-eval/20261214T113832Z-366-qqp/cache-eval.md](results/cache-eval/20261214T113832Z-366-qqp/cache-eval.md)

### Personal-data detection on a public labelled set

Precision and recall per kind on a fixed sample of English texts from ai4privacy/pii-masking-200k ([ADR 0008](docs/adr/0008-comparison-and-eval.md)). The dataset holds synthetic card numbers that often fail the Luhn check, non-US social numbers, and unlabelled numeric classes (IMEIs, account numbers, IBANs) left in the text so false triggers count against precision.

5000 labelled samples.

| kind | in samples | reported | correct | precision | recall |
| --- | --- | --- | --- | --- | --- |
| email | 486 | 487 | 484 | 99.4% | 99.6% |
| phone | 270 | 618 | 269 | 43.5% | 99.6% |
| card | 294 | 56 | 25 | 44.6% | 8.5% |
| ssn | 246 | 98 | 98 | 100.0% | 39.8% |
| ip | 416 | 416 | 416 | 100.0% | 100.0% |

Source: [pii-eval/20261214T113832Z-366-ai4privacy/pii-eval.md](results/pii-eval/20261214T113832Z-366-ai4privacy/pii-eval.md)

### Rate limiter, time per request

Micro-benchmark, one thread ([EXP-01](docs/experiments/EXP-01-limiter-clock.md)).

```
node v24.22.1
1 key                        median 187.1 ns/request   (min 181.2, max 205.6, 7 runs of 2000000)
1,000 keys                   median 216.7 ns/request   (min 195.6, max 242.0, 7 runs of 2000000)
100,000 keys                 median 288.2 ns/request   (min 274.4, max 304.4, 7 runs of 2000000)
```

Source: [micro/m6/limiter.txt](results/micro/m6/limiter.txt)

### Masking, time per call

Micro-benchmark, one thread.

```
node v24.22.1, median of 7 runs
mask: request with nothing to mask     54.4 us   (1.8 KiB)
mask: request with personal data       36.0 us   (1.8 KiB)
unmask: whole reply                     7.6 us   (1.8 KiB)
unmask: stream                        546.5 us   (16.2 KiB)
```

Source: [micro/m5/pii.txt](results/micro/m5/pii.txt)

<!-- results:end -->

---

## Optimization journal

Every performance change was tested on its own branch against the base commit using alternating processes or
paired end-to-end runs, judged by an exact Mann-Whitney U test (`p < 0.05`) plus a relative change floor, and
written up regardless of outcome ([docs/experiments/README.md](docs/experiments/README.md)):

| Experiment | Hypothesis | Verdict |
| --- | --- | --- |
| [EXP-01: Single clock read per rate-limit decision](docs/experiments/EXP-01-limiter-clock.md) | Share one `performance.now()` read across buckets in `RateLimiter.admit` | **Kept** (merged) |
| [EXP-02: Single raw-body scan on clean requests](docs/experiments/EXP-02-pii-single-scan.md) | Skip per-string PII pass when an escape-free body has no raw match | **Not merged** (faster on clean traffic, slower when PII is present) |
| [EXP-03: Flat `Float32Array` vector storage](docs/experiments/EXP-03-flat-vectors.md) | Pack semantic-cache vectors contiguously in one typed array | **Reverted** (no speedup; dot product dominates) |
| [EXP-04: Index-based `SseUnmasker` buffer walk](docs/experiments/EXP-04-sse-scan-index.md) | Walk pending SSE text by regex offset instead of slicing per event | **Reverted** (V8 slices are already cheap; showed pooled rounds overstate significance) |
| [EXP-05: Larger V8 young generation](docs/experiments/EXP-05-semi-space.md) | Run the gateway with `--max-semi-space-size=64` to cut p99 GC pauses | **Reverted** (indistinguishable from noise at benchmark load) |
| [EXP-06: Batched access-log writes](docs/experiments/EXP-06-batched-access-log.md) | Flush JSON access-log lines on a timer instead of per request | **Reverted** (no p99 gain; risks losing lines on crash) |

---

## Design records

- [PLAN.md](PLAN.md): scope, integrity rules, benchmark methodology and milestone roadmap
- [docs/benchmarking.md](docs/benchmarking.md): step-by-step instructions to reproduce every measurement
- [docs/dependencies.md](docs/dependencies.md): why runtime dependencies are zero and what dev/eval tools do
- [docs/research/gateway-landscape.md](docs/research/gateway-landscape.md): published vendor claims and gaps
- **Animated HTML explainers** (open directly in a browser):
  - [docs/explainers/request-path.html](docs/explainers/request-path.html): step-by-step walk-through of one request through `sluice`
  - [docs/explainers/open-vs-closed-loop.html](docs/explainers/open-vs-closed-loop.html): why closed-loop load generators hide tail-latency stalls
- **Architecture Decision Records:**
  - [ADR 0001: Measurement harness](docs/adr/0001-measurement-harness.md)
  - [ADR 0002: Cross-check method against autocannon](docs/adr/0002-cross-check-method.md)
  - [ADR 0003: Honest v0 pass-through proxy](docs/adr/0003-v0-proxy.md)
  - [ADR 0004: Timeouts, retry budget, circuit breaker and failover](docs/adr/0004-resilience.md)
  - [ADR 0005: Token-bucket rate limits and micro-dollar ledger](docs/adr/0005-limits-and-ledger.md)
  - [ADR 0006: Exact and semantic caching](docs/adr/0006-cache.md)
  - [ADR 0007: Streaming-safe personal-data masking](docs/adr/0007-pii-masking.md)
  - [ADR 0008: Bifrost (Go) comparison, public-data evaluations and generated README](docs/adr/0008-comparison-and-eval.md)
