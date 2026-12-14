# sluice

An LLM gateway built to be measured. Working name.

**Status: milestone M4.** The gateway checks a client key, swaps in the provider key, forwards the request
byte for byte and streams the reply back unchanged. It survives misbehaving providers (timeouts, budgeted
retries, fallback, circuit breakers, all only before the first byte of a reply), enforces per-key request and
token limits, and writes every request to a usage ledger that reconciles with the provider's own count. It can
answer repeated requests from an exact cache and near-identical ones from a semantic cache; the semantic cache's
false-hit rate is measured with `src/bin/cache-eval.ts` on labelled prompt pairs. Masking of personal data is not
built yet. The measuring instruments around it are a fake LLM provider with scripted timing and fault injection
and an open-loop load generator. There are no published numbers yet; every number that appears here later will
be generated from a committed result file by the benchmark harness.

```bash
npm ci            # dev tools only: TypeScript and Biome
npm run check     # type check, lint, tests
```

Node 24 runs the TypeScript sources directly; there is no build step. See [docs/benchmarking.md](docs/benchmarking.md)
for running the harness and [docs/adr/0001-measurement-harness.md](docs/adr/0001-measurement-harness.md) for why it
measures the way it does.

```bash
node src/bin/keygen.ts --id my-app            # prints a client key once, and the hash for the config
cp sluice.example.json sluice.json            # put the hash under "keys"
OPENAI_API_KEY=... node src/bin/sluice.ts --config sluice.json
```

- [PLAN.md](PLAN.md) - design, benchmark method and roadmap
- [docs/explainers/request-path.html](docs/explainers/request-path.html) - animated walk-through of one request (open in a browser)
- [docs/explainers/open-vs-closed-loop.html](docs/explainers/open-vs-closed-loop.html) - why the load generator sends on a timetable and never waits
- [docs/research/gateway-landscape.md](docs/research/gateway-landscape.md) - what already exists and what nobody has measured
