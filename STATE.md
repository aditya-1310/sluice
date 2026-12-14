# STATE - where the project stands

Any session or model resuming this work reads this file first. Update it at the end of every step, then commit and push.

Last updated: 2026-12-14 12:00 IST

## Phase

PLANNING COMPLETE. No gateway code exists yet.

Next: settle the language (see Open decisions), then update PLAN.md sections 5, 6 and 10 for it and start M0.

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
- [x] Machine probe: 8 cores / 16 threads, 7.8 GB RAM, Windows 11, WSL2 Ubuntu-22.04, Docker 28, Rust 1.97, Go 1.27.4 (Windows only)
- [x] Private GitHub repo created and first push
- [x] One-shot resume scheduled in the planning session for 2026-12-14 05:53 IST

## Next steps (in order)

1. [x] Write `PLAN.md` in full. Done and pushed.
2. [x] Build `docs/explainers/request-path.html`. Done: four scenarios, checked in Chrome with no console errors.
3. [x] Append the WebSearch supplemental results and the X posts to the last30days raw file. Done.
4. [x] Save a project memory pointing at this repo and this file. Done.
5. [x] Final report delivered to the owner on 2026-12-14.

## Open decisions (defaults apply unless the owner says otherwise)

| Decision | Default |
|---|---|
| Language | **REOPENED 2026-12-14: the owner does not know Go and asked to switch. Choosing between Java 21 and TypeScript on Node.js. M0 is paused until this is settled; no gateway code exists.** Earlier state: Go 1.27.4 installed on Windows from the official zip (checksum verified) at `C:\Users\bhada\sdk\go1.27.4`, on the user PATH. Go inside WSL2 is not installed yet; M0 needs it for `-race` and benchmarks. |
| Name | `sluice` |
| Spend | $0: mock upstream, local embeddings, free tiers |
| Skills to install | **Done 2026-12-14:** 11 skill folders in `.claude/skills/`, see the "Installed" section of `docs/research/agent-skills.md`. |
| Repo visibility | private until the first real numbers exist |
