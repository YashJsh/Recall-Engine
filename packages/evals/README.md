# @recall/evals

Measures how well Recall remembers (see #26). Private; not published.

```sh
pnpm eval:<name> [--runs 3] [--split dev|heldout|all]   # e.g. pnpm eval:example
pnpm test:evals                                          # harness unit + integration tests
pnpm --filter @recall/evals dataset:release <eval>/v<N>  # freeze a dataset version
```

Needs Postgres, Redis and Qdrant running (`pnpm db:up`, `pnpm qdrant:up`). Prints a summary
table and the change from the previous result, and writes `results/<date>-<eval>-<split>.json`.

## Layout

- `src/harness/` runs an eval N times (mean ± spread), loads datasets, writes and diffs results, retries 429s.
- `src/judges/` LLM judge for any OpenAI-compatible API, verdicts cached in `.judge-cache/`.
- `src/isolation/` every run gets a fresh `eval-<runId>` tenant and the `eval_facts` / `eval_episodes`
  collections, deleted afterwards. Any other tenant or collection is refused.
- `src/metrics/` precision/recall/F1, Recall@k, MRR, p50/p95: pure functions.
- `src/evals/` one file per eval, registered in `src/evals/index.ts`:
  - `retrieval`: seeds `datasets/retrieval/v1/memories.json` directly, then scores Recall@3/5, MRR and
    reached-prompt (real top-k and threshold, via `saveTurnAndRecall`) for facts and episodes. One run
    by default (deterministic). `--sweep` prints a top-k × threshold grid and recommended settings.
  - `extraction`: replays each labeled message through the real pipeline (`appendMessages` at midday
    UTC on the case's `writtenAt`, then `processPendingExtractions`), one user per case, and scores
    what was saved from the target message: precision, recall, F1 (exact text match, else the judge),
    kind/category/date accuracy over matched pairs, and skip accuracy. Labels marked `optional` are
    neither a miss when absent nor junk when present. 3 runs by default; `--verdicts` prints every
    judge verdict for hand-checking. Needs `GROQ_API_KEY` (extractor and judge).
- `datasets/<eval>/v<N>/{dev,heldout}/*.json` hand-written cases (JSON arrays with a unique `id`).
- `results/` committed result files.

## Judge settings

| Variable | Default |
|---|---|
| `EVAL_JUDGE_BASE_URL` | `https://api.groq.com/openai/v1` |
| `EVAL_JUDGE_API_KEY` | `GROQ_API_KEY` |
| `EVAL_JUDGE_MODEL` | `qwen/qwen3.8-27b` |
| `EVAL_JUDGE_REASONING_EFFORT` | `none` (set empty for providers that reject `reasoning_effort`) |

## Dataset rules

Write expected answers before running Recall on a case. A released version (listed in
`datasets/hashes.json`) is frozen: the harness refuses to run if its files change, so copy it to
`v<N+1>`, edit that, and release it. Results from different dataset versions are never compared.
Tune only against `dev`; run `heldout` only before a release or write-up.
