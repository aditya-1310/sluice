# ADR 0008: external comparison, public-data evaluations and generated README

Date: 2026-12-14. Status: accepted.

M7 closes the loop between the harness and the published document: sluice is measured beside an external Go
gateway under the same harness, the semantic cache and personal-data detectors are evaluated on public
labelled datasets, and the README tables are generated directly from `results/`.

## Decisions

1. **Comparison target: Bifrost (Go), measured by the same paired harness.** The initial roadmap also considered
   LiteLLM (Python) and Portkey (TypeScript). M7 focuses on Bifrost alone so that TypeScript on Node.js is
   measured directly against a compiled Go gateway running as a native Linux binary, without Docker virtualisation
   overhead on an 8 GB machine. `bench/run-paired.sh` accepts `GATEWAY=bifrost` (with `BIFROST_BIN` pointing to
   the native `bifrost-http` binary). Both gateways run as plain Linux processes pinned to the same CPU core,
   against the same `mockllm` process and load generator on their own cores, on `bench/scenarios/compare-stream.json`
   and `compare-nonstream.json` (`model: "openai/mock-model"`, which Bifrost uses to route to its OpenAI provider
   and `mockllm` echoes back). Bifrost's config has `enable_logging: false`, stores off and no inference auth (the
   closest it comes to a pure pass-through), while sluice runs with its default virtual-key check and access log
   enabled. Both configs are saved inside their result folders so the difference in work done is explicit rather
   than hidden.

2. **Semantic-cache evaluation on Quora Question Pairs with a local CPU embedding model.** Rather than a larger
   gated trace that exceeds the machine's RAM budget, M7 uses the GLUE Quora Question Pairs validation split as a
   compact, public duplicate-question benchmark verified by SHA-256. `bench/eval/fetch_qqp.py` downloads the split
   into `data/raw/` (git-ignored; Quora's terms do not permit redistribution) and draws a deterministic 5,000-pair
   sample (`seed = 1`). `bench/eval/embed_server.py` serves `BAAI/bge-small-en-v1.5` locally over
   `POST /v1/embeddings` using `fastembed` (`0.9.1`) on CPU, and `src/bin/cache-eval.ts` sweeps cosine-similarity
   thresholds from `0.80` to `0.99`. Only the resulting table and provenance metadata are committed under
   `results/cache-eval/`.

3. **Personal-data evaluation on `ai4privacy/pii-masking-200k`.** `bench/eval/fetch_pii.py` downloads
   `english_pii_43k.jsonl` into `data/raw/` (git-ignored) and draws a deterministic 5,000-row sample (`seed = 1`).
   Labels corresponding to sluice's five rule-based detectors are mapped (`EMAIL` -> `email`, `PHONENUMBER` ->
   `phone`, `CREDITCARDNUMBER` -> `card`, `SSN` -> `ssn`, and `IPV4` plus non-IPv6 `IP` -> `ip`). Other classes
   in the text (names, dates, IMEIs, VINs, IBANs, IPv6 addresses) stay in the text unlabelled, so false triggers
   on unrelated numbers count against precision. `src/bin/pii-eval.ts` produces the committed table under
   `results/pii-eval/`.

4. **Numbers in `README.md` are generated and verified in CI.** `src/bin/readme.ts` replaces the block between
   `<!-- results:start -->` and `<!-- results:end -->` by copying tables verbatim from the newest matching run
   folders under `results/`, or printing `Not run.` when a folder is absent. CI runs
   `node src/bin/readme.ts --check` so hand-edited or stale numbers fail the build.
