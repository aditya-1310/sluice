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

- [PLAN.md](PLAN.md) - the end-to-end build plan
- [STATE.md](STATE.md) - what is done and what comes next
- [docs/explainers/request-path.html](docs/explainers/request-path.html) - animated walk-through of one request (open in a browser)
- [docs/explainers/open-vs-closed-loop.html](docs/explainers/open-vs-closed-loop.html) - why the load generator sends on a timetable and never waits
- [docs/research/gateway-landscape.md](docs/research/gateway-landscape.md) - what already exists and what nobody has measured
- [docs/research/agent-skills.md](docs/research/agent-skills.md) - the AI-agent skills used to build this, and why so few

## AI usage statement

This project is built with AI coding agents. The plan, the code and the reviews are agent-assisted.
The owner runs every experiment, writes the experiment log, and can explain every component.
The README will say exactly which parts were written by whom once code exists.
