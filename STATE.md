# STATE - where the project stands

Any session or model resuming this work reads this file first. Update it at the end of every step, then commit and push.

Last updated: 2026-12-14 17:45 IST

## Phase

EXECUTION. M0 code is merged; the gateway itself does not exist yet (that starts in M1).

Next: the owner's M0 runs above, then milestone M1 (honest v0 proxy and baseline) on a new branch.

## Agreements with the owner

- Project: an AI (LLM) gateway whose selling point is honest, reproducible measurement. Working name `sluice`.
- Plan on Fable 5.2 (high effort). The owner switches to Opus 5.5 for execution. Ultracode / multi-agent workflows stay off.
- This repo is private on GitHub and is pushed after every finished step. Going public is the owner's call.
- The owner studies and explains everything after it is built, runs every experiment and writes the experiment log in their own words.
- Verifiers first: tests and acceptance checks are written before each implementation.
- A second agent reviews code before anything is merged to `main` or tagged.
- Commits are plain developer commits: no AI co-author or "generated with" lines, in commits or pull requests.
- No real API keys are ever handled by the agent. The owner sets keys in their own environment.

## Done

- [x] Research: which project to build (earlier report; pick 1 = AI gateway)
- [x] Research: gateway landscape -> `docs/research/gateway-landscape.md`
- [x] Research: agent skills -> `docs/research/agent-skills.md`
- [x] last30days engine run for "Claude Code skills" (raw file: `C:\Users\bhada\Documents\Last30Days\claude-code-skills-raw-v3.md`,
      compact output: `C:\Users\bhada\AppData\Local\Temp\claude\s\873483446051\scratchpad\runC_out.md`)
- [x] X read in the owner's browser for the skills topic (findings are in `docs/research/agent-skills.md`)
- [x] Machine probe: 8 cores / 16 threads, 7.8 GB RAM, Windows 11, WSL2 Ubuntu-22.04, Docker 28, Rust 1.97, Node 24.22.1, Java 21
- [x] Private GitHub repo created and first push
- [x] One-shot resume scheduled in the planning session for 2026-12-14 05:53 IST

## Milestone M0 (merged to `main` in pull request 1 on 2026-12-14)

Built and tested (70 tests pass on Windows and on Linux in WSL2):
- [x] Node project: strict TypeScript, Biome, `npm run check`
- [x] `mockllm`: scripted timing, fault injection, usage ledger, deterministic per request id
- [x] `loadgen`: open loop, latency from intended send time, failure kinds, self-monitoring
- [x] Report tool (summary and noise tables), environment capture in every result
- [x] `bench/run-aa.sh`, ADR 0001, `docs/benchmarking.md`, study guide `docs/study/M0-measuring-instruments.md`
- [x] Short end-to-end smoke run on Linux (results deliberately not kept)

Review: a second agent reviewed the whole branch. Its findings (unreachable 413, error frames counted as success,
first token counted on the role-only chunk, result files marking runs dirty, run script with no startup checks,
zeros printed for runs with no successes) are fixed, each with a test. 70 tests pass on Windows and Linux; CI is green.

Cross-check: `bench/cross-check.sh` compares loadgen with autocannon one request at a time (ADR 0002 explains why
not under load). The agent's trial run passed; those numbers were not kept.

A second review covered everything written after the first one (the review fixes and the cross-check).
It found nothing serious; four small issues were fixed before the merge.

Still open before M0 is done:
1. [ ] **Owner:** in a clean Linux copy, run `bench/run-aa.sh` for both A/A scenarios and `bench/cross-check.sh`
       (see `docs/benchmarking.md`), then commit the result folders unchanged.
2. [ ] Tag `m0` once those results are in.

Small follow-ups, not blocking:
- CI warns that `actions/checkout@v4` and `actions/setup-node@v4` target a deprecated Node version; move to their current major versions.
- ADR 0002 has an open question (why loadgen reads a few ms higher at p90 one-at-a-time) for the experiment log.

Then: milestone M1 (honest v0 proxy and baseline).

## Open decisions (defaults apply unless the owner says otherwise)

| Decision | Default |
|---|---|
| Language | **Decided 2026-12-14: TypeScript on Node.js 24.** The owner does not know Go. Go was installed earlier the same day (Windows `C:\Users\bhada\sdk\go1.27.4`, WSL `~/sdk/go1.27.4`) and is now unused. |
| Name | `sluice` |
| Spend | $0: mock upstream, local embeddings, free tiers |
| Skills | 7 skill folders in `.claude/skills/` from mattpocock/skills. The 4 Go skills were removed when the language changed. |
| Repo visibility | private until the first real numbers exist |
