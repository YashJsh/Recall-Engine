# @recall/evals

Measures how well Recall remembers (see #26). Private; not published.

```sh
pnpm eval:<name> [--runs 3] [--split dev|heldout|all]   # example, retrieval, extraction, updates
pnpm test:evals                                          # harness unit + integration tests
pnpm eval:<name> --dataset-version v2                  # run another dataset version (evals are pinned to v1)
pnpm eval:<name> --cases id,id                          # only these cases; saved in results/partial, never compared with full runs
pnpm --filter @recall/evals dataset:release <eval>/v<N>  # freeze a dataset version
pnpm judge:check                                         # agreement of the configured judge with hand labels
```

Needs Postgres, Redis and Qdrant running (`pnpm db:up`, `pnpm qdrant:up`). Prints a summary
table and the change from the previous result, and writes `results/<date>-<HHMM>-<eval>-<split>.json` (UTC).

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
    kind/category/date accuracy over matched pairs, and skip accuracy. Category is not
    scored while the datasets use the old three categories. Labels marked `optional` are
    neither a miss when absent nor junk when present. 3 runs by default; `--verdicts` prints every
    judge verdict for hand-checking. `--concurrency 5` runs five cases at once. Needs `RECALL_LLM_API_KEY` (extractor) and `EVAL_JUDGE_API_KEY` (judge).
  - `updates`: replays scripted scenarios (dated sessions days apart, one conversation each) through
    the real pipeline, one user per scenario, extracting after each session. Then code checks through
    the public API: how many active or superseded facts (`semanticMemory.getById` on every fact saved)
    or episodes (`episodicMemory.list`) match a case-insensitive regex, and whether the top
    `semanticMemory.retrieve` hit for a question matches. Scores the share of scenarios where every
    check passed, plus new failures apart from scenarios marked `knownFailure` (e.g. #24), and lists
    flaky scenarios (pass in some runs only). 3 runs by default. Needs `RECALL_LLM_API_KEY`.
- `datasets/<eval>/v<N>/{dev,heldout}/*.json` hand-written cases (JSON arrays with a unique `id`).
- `results/` committed result files.

## Judge settings

Default: Mistral Large 3 on Amazon Bedrock's OpenAI-compatible endpoint. Any OpenAI-compatible API works.

| Variable | Default |
|---|---|
| `EVAL_JUDGE_BASE_URL` | `https://bedrock-mantle.us-east-1.api.aws/v1` |
| `EVAL_JUDGE_API_KEY` | none (a Bedrock API key); `GROQ_API_KEY` is used only for a Groq URL |
| `EVAL_JUDGE_MODEL` | `mistral.mistral-large-3-675b-instruct` |
| `EVAL_JUDGE_REASONING_EFFORT` | not sent (`none` turns off Qwen3 thinking on Groq) |

Before switching judges, run `pnpm judge:check`: it runs the configured judge on `datasets/judge-check/`
(21 verdicts hand-checked from the first extraction run plus 13 hand-written near-misses) and prints
the agreement rate and every disagreement.

## Dataset rules

Write expected answers before running Recall on a case. A released version (listed in
`datasets/hashes.json`) is frozen: the harness refuses to run if its files change, so copy it to
`v<N+1>`, edit that, and release it. Results from different dataset versions are never compared.
Tune only against `dev`; run `heldout` only before a release or write-up.
