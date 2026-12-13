# STATE - where the project stands

Any session or model resuming this work reads this file first. Update it at the end of every step, then commit and push.

Last updated: 2026-12-14 03:15 IST (steps 2, 3 and 5 wait for the 05:53 resume; usage limit was close)

## Phase

PLANNING. No gateway code exists yet. Nothing has been installed for this project.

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
- [x] Machine probe: 8 cores / 16 threads, 7.8 GB RAM, Windows 11, WSL2 Ubuntu-22.04, Docker 28, Rust 1.97, Go NOT installed
- [x] Private GitHub repo created and first push
- [x] One-shot resume scheduled in the planning session for 2026-12-14 05:53 IST

## Next steps (in order)

1. [x] Write `PLAN.md` in full. Done and pushed.
2. [ ] Build `docs/explainers/request-path.html`: a self-contained animated explainer of one request going through the gateway
       (auth -> rate limit -> PII mask -> cache -> route/breaker -> upstream -> SSE relay -> ledger). Check it in the owner's Chrome
       in a tab the agent opens and then closes. Commit and push.
3. [ ] Append the WebSearch supplemental results and the X posts to the last30days raw file (skill Step 2.5).
4. [x] Save a project memory pointing at this repo and this file. Done.
5. [ ] Final report to the owner: skills research in the last30days output format (read the skill's `references/synthesis.md` first),
       a summary of the plan, the open decisions, and the reminder to switch to Opus before execution.

## Open decisions (defaults apply unless the owner says otherwise)

| Decision | Default |
|---|---|
| Language | Go (needs `winget install GoLang.Go`, owner's OK required) |
| Name | `sluice` |
| Spend | $0: mock upstream, local embeddings, free tiers |
| Skills to install | the short list in `docs/research/agent-skills.md`, owner's OK required |
| Repo visibility | private until the first real numbers exist |
