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

## Offline evaluations only (optional, Python)

Used only by `bench/run-evals.sh` (`bench/eval/`) in a separate Python virtual environment, never by the
gateway or `npm run check`:

| Package | Why |
|---|---|
| `fastembed==0.9.1` | Runs `BAAI/bge-small-en-v1.5` locally on CPU for `bench/eval/embed_server.py`. |
| `pyarrow==26.0.1` | Reads the GLUE Quora Question Pairs Parquet split in `bench/eval/fetch_qqp.py`. |
