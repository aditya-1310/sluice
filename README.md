# sluice

An LLM gateway built to be measured. Working name.

**Status: milestone M0.** The measuring instruments exist: a fake LLM provider with scripted timing and
fault injection, and an open-loop load generator. The gateway itself is not written yet, and there are no
benchmark numbers yet. Every number that appears in this README later will be generated from a committed
result file by the benchmark harness.

```bash
npm ci            # dev tools only: TypeScript and Biome
npm run check     # type check, lint, tests
```

Node 24 runs the TypeScript sources directly; there is no build step. See [docs/benchmarking.md](docs/benchmarking.md)
for running the harness and [docs/adr/0001-measurement-harness.md](docs/adr/0001-measurement-harness.md) for why it
measures the way it does.

- [PLAN.md](PLAN.md) - design, benchmark method and roadmap
- [docs/explainers/request-path.html](docs/explainers/request-path.html) - animated walk-through of one request (open in a browser)
- [docs/explainers/open-vs-closed-loop.html](docs/explainers/open-vs-closed-loop.html) - why the load generator sends on a timetable and never waits
- [docs/research/gateway-landscape.md](docs/research/gateway-landscape.md) - what already exists and what nobody has measured
