# Agent skills for building this project (researched 2026-12-14)

Question: which Claude Code skills are worth using while building the gateway, beyond what is already installed.

## Evidence

- skills.sh leaderboard (fetched 2026-12-14): `grill-me` 1.7M installs and `grill-with-docs` 1.5M, both from mattpocock/skills, are in the all-time top 10.
- mattpocock/skills: 346k stars, MIT, 27 skills. https://github.com/mattpocock/skills
  - Workflow from its own router skill: `/grill-with-docs` -> `/to-spec` -> `/to-tickets` -> `/implement` (calls `/tdd` and `/code-review`) -> `/pr`, `/retro`.
  - Matt Pocock, 2026-11-18: a 70-minute video of a 21,000-line PR built with `/grill-with-docs`, `/retro` and human review. https://x.com/mattpocockuk/status/2123098316867051991
  - His own advice, 2026-11-19: "Relentlessly prune your setup". https://x.com/mattpocockuk/status/2123316173366296886
- Practitioner reports on X: Erick Wendel uses `/grill-me` "for everything" (2026-11-19, https://x.com/erickwendel/status/2123181404309561359);
  Hugo Doria recommends Pocock's set and names `/grill-me` first (2026-12-01, https://x.com/hdoria/status/2127780756432826399).
- obra/superpowers: 337k stars. Plan/execute/TDD/debug skills. https://github.com/obra/superpowers
- samber/cc-skills-golang: 4.1k stars, 46 Go skills including golang-benchmark, golang-performance, golang-testing, golang-concurrency. https://github.com/samber/cc-skills-golang
- skills.pub comparison (runs 2026-11-28, 24 headless runs): the model auto-invoked superpowers skills in 4 of 6 runs and never auto-invoked Pocock's. Small test.
  https://skills.pub/en/blog/superpowers-vs-mattpocock-skills-compared
- Criticism:
  - Microsoft, "stop skillmaxxing": 50 skills cost about 10k tokens before any prompt. https://developer.microsoft.com/blog/stop-skillmaxxing-save-your-tokens/
  - Discovery ceiling: roughly 32 skill descriptions fit the budget at 200K context. https://dev.to/cdelgado70/skills-and-the-discovery-ceiling-why-your-ai-coding-agent-ignores-most-of-what-you-install-45f9
  - Snyk scanned 3,984 skills and found 76 confirmed malicious payloads. https://research.snyk.io/blog/agent-skills-threat-landscape/
- Most X posts on the topic this month are promotional "N repos" lists with no usage detail. They were not used as evidence.

## Decision: a small stack, invoked by name

Already installed and used in the plan: karpathy-guidelines, code-review, security-review, simplify,
experimental-design, statistical-analysis, dataviz, agency-technical-writer, graphify, claude-api.

Recommended to add (needs the owner's OK, read each SKILL.md first, nothing installed yet):

| Skill | From | Used for | Install |
|---|---|---|---|
| grill-with-docs | mattpocock/skills | Before each milestone: interview that pins down the design and writes ADRs plus a glossary | `npx skills@latest add mattpocock/skills --skill grill-with-docs` |
| tdd | mattpocock/skills | Red-green-refactor inside each milestone | same repo, `--skill tdd` |
| diagnosing-bugs | mattpocock/skills | Hard bugs and performance regressions | same repo, `--skill diagnosing-bugs` |
| teach | mattpocock/skills | The owner's learning: HTML lessons with quizzes and learning records per milestone | same repo, `--skill teach` |
| handoff | mattpocock/skills | Passing work between sessions and models | same repo, `--skill handoff` |
| golang-benchmark, golang-performance, golang-testing, golang-concurrency | samber/cc-skills-golang | Go-specific benchmarking with benchstat, profiling, race-safe concurrency | `npx skills add https://github.com/samber/cc-skills-golang --skill <name>` |

Not recommended here:
- `to-spec`, `to-tickets`, `implement-spec`: they need an issue tracker and spawn a subagent per ticket in separate worktrees. Too heavy for a solo learning project on an 8 GB laptop; PLAN.md and STATE.md do this job.
- superpowers: overlaps with the set above and was the slowest in the one comparison found. Installing both doubles the context cost.
- Any skill from an unknown author: the Snyk numbers make "read it first" a rule, not a suggestion.

Rules: invoke the Pocock skills explicitly with `/name` (they did not auto-trigger in the one test found),
install single skills rather than whole collections, and verify exact install flags against each README at install time.

## Installed (2026-12-14, owner approved)

Installed into this project only, at `.claude/skills/` (git-ignored: third-party MIT content, not part of this repo).
Installed by copying the reviewed folders from a pinned clone, not through an installer, so what was read is what runs.

| Source | Pinned commit | Skills |
|---|---|---|
| mattpocock/skills | `dc4eb4d7e5e8c7a6720fb10d7823984ad11b49bf` (2026-12-13) | grill-with-docs, grilling, domain-modeling, tdd, diagnosing-bugs, teach, handoff |
| samber/cc-skills-golang | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` (2026-12-01) | golang-benchmark, golang-performance, golang-testing, golang-concurrency |

`grilling` and `domain-modeling` were added because `grill-with-docs` only calls those two.

Review before install: all SKILL.md files and the Pocock support files were read in full; the Go skills' reference pages
(about 5,000 lines) were scanned for commands, links, hidden characters and install steps rather than read line by line.
No prompt injection, hidden text or unexpected hosts were found.

Local changes to the installed copies:
- Removed the `allowed-tools` line from the four Go skills. It would have pre-approved `go`, `git`, `curl`, web fetches and
  sub-agents without a permission prompt. The skills now only give advice.
- Left out the `evals/` and `agents/` folders (test data and Codex metadata).

Project rules that override what these skills say:
- The Go skills suggest fanning out 3 to 5 sub-agents and using `ultracode`. Not here: one thing at a time (PLAN.md section 11, rule 4).
- `golang-performance` shows `DisableKeepAlives`, a 10 s `WriteTimeout` and a 5 s `ReadTimeout`. Those are for crawlers and
  ordinary servers; a streaming proxy sets timeouts deliberately (PLAN.md section 4, step 7).
- `tdd` may refer to a `codebase-design` skill that is not installed; skip that reference.
- Run `/teach` from a `learn/` subfolder so its lesson files stay out of the repo root.
- Tools the Go skills assume but do not install: `benchstat` (needed in M0), `gotests`, `goleak`. Each needs the owner's OK when first used.

## Language change (2026-12-14)

The project moved from Go to TypeScript before any code was written. The four Go skills
(golang-benchmark, golang-performance, golang-testing, golang-concurrency) were deleted from `.claude/skills/`.
No TypeScript-specific skill was added: the seven remaining skills are language-neutral, and a small stack is the point.
The `samber/cc-skills-golang` rows and notes above are kept as a record of what was reviewed.
