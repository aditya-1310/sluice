# Dependencies

Rule: Node's standard library first. Every package here has a reason, and versions are pinned exactly.

## Runtime

None. The fake provider, the load generator and the report tool use only Node 24 built-ins
(`node:http`, `node:perf_hooks`, `node:test`, `node:util`).

## Development only

| Package | Why |
|---|---|
| `typescript` | Type checking (`tsc --noEmit`). Node runs the `.ts` files itself by stripping types, so nothing is compiled. |
| `@types/node` | Types for Node's built-in modules. |
| `@biomejs/biome` | Formatter and linter in one tool, instead of ESLint plus Prettier and their plugins. |
| `autocannon` | An established HTTP load tester, used only by `bench/cross-check.sh` to check our load generator against an independent tool. Pulls in about a hundred small packages, none of which ship with the gateway. |
