import { randomBytes } from "node:crypto";
import type { RecallEngine, RecallMemoryScope } from "@recall/engine";
import { EVAL_TENANT_PREFIX, openIsolatedRun, type EvalEngineOptions } from "../isolation/isolation.js";
import { createJudgeFromEnv, type Judge } from "../judges/judge.js";
import { summarizeRuns } from "../metrics/index.js";
import { DATASETS_DIR, JUDGE_CACHE_DIR, PACKAGE_ROOT, RESULTS_DIR } from "../paths.js";
import { loadDataset, type DatasetCase, type Split, type SplitSelection } from "./datasets.js";
import {
  compareResults,
  findPreviousResult,
  gitState,
  writeResult,
  type CaseResult,
  type EvalResultFile,
  type ResultComparison,
  type RunResult,
} from "./results.js";

export interface EvalRunContext<Case extends DatasetCase> {
  /** Engine connected to the `eval_*` collections. */
  engine: RecallEngine;
  /** A fresh `eval-<runId>` tenant, empty at the start of the run. */
  scope: RecallMemoryScope;
  cases: Array<Case & { split: Split }>;
  /** Present when the eval sets `usesJudge`. */
  judge: Judge | null;
  runIndex: number;
  runId: string;
}

export interface EvalRunOutput {
  /** Metric values for this run; null where undefined (see metrics conventions). */
  metrics: Record<string, number | null>;
  cases: CaseResult[];
}

/** One eval. Later phases add one of these per file under `src/evals/`. */
export interface EvalDefinition<Case extends DatasetCase = DatasetCase> {
  name: string;
  /** Folder under `datasets/`. */
  dataset: string;
  usesJudge?: boolean;
  engineOptions?: EvalEngineOptions;
  run(context: EvalRunContext<Case>): Promise<EvalRunOutput>;
}

export interface RunEvalOptions {
  runs?: number;
  split?: SplitSelection;
  datasetsDir?: string;
  resultsDir?: string;
  /** Overrides the judge built from EVAL_JUDGE_* (tests pass a fake). */
  judge?: Judge;
  log?: (line: string) => void;
}

export interface RunEvalOutcome {
  result: EvalResultFile;
  path: string;
  comparison: ResultComparison;
}

/**
 * Runs an eval `runs` times, each in a fresh tenant that is deleted afterwards, then writes the
 * results file and compares it with the previous one for the same eval and split.
 */
export async function runEval<Case extends DatasetCase>(
  definition: EvalDefinition<Case>,
  options: RunEvalOptions = {},
): Promise<RunEvalOutcome> {
  const runs = options.runs ?? 3;
  if (!Number.isInteger(runs) || runs < 1) throw new Error("runs must be a positive integer");
  const split = options.split ?? "dev";
  const resultsDir = options.resultsDir ?? RESULTS_DIR;
  const log = options.log ?? (() => undefined);

  // Integrity check first: a tampered released dataset fails before anything connects.
  const dataset = await loadDataset<Case>(options.datasetsDir ?? DATASETS_DIR, definition.dataset, split);
  if (dataset.cases.length === 0) throw new Error(`Dataset ${dataset.name}/${dataset.version} has no ${split} cases`);
  const judge = definition.usesJudge ? options.judge ?? createJudgeFromEnv(JUDGE_CACHE_DIR) : null;
  const previous = await findPreviousResult(resultsDir, definition.name, split);
  const createdAt = new Date();
  const id = newRunId(createdAt);

  const runResults: RunResult[] = [];
  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const runId = `${id}-${runIndex + 1}`;
    const tenant = `${EVAL_TENANT_PREFIX}${runId}`;
    log(`run ${runIndex + 1}/${runs} (tenant ${tenant})`);
    const isolated = await openIsolatedRun(tenant, definition.engineOptions);
    try {
      const output = await definition.run({
        engine: isolated.engine,
        scope: isolated.scope,
        cases: dataset.cases,
        judge,
        runIndex,
        runId,
      });
      runResults.push({ runIndex, runId, tenant, metrics: output.metrics, cases: output.cases });
    } finally {
      await isolated.cleanup();
    }
  }

  const metricNames = [...new Set(runResults.flatMap((run) => Object.keys(run.metrics)))].sort();
  const git = gitState(PACKAGE_ROOT);
  const result: EvalResultFile = {
    eval: definition.name,
    id,
    createdAt: createdAt.toISOString(),
    gitSha: git.sha,
    gitDirty: git.dirty,
    split,
    dataset: { name: dataset.name, version: dataset.version, hash: dataset.hash, released: dataset.released },
    models: {
      judge: judge ? { baseUrl: judge.baseUrl, model: judge.model } : null,
      extractor: process.env.GROQ_MODEL || null,
    },
    engineConfig: {
      options: { ...definition.engineOptions },
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[0].startsWith("RECALL_") && entry[1] !== undefined),
      ),
    },
    metrics: Object.fromEntries(metricNames.map((name) => [name, summarizeRuns(runResults.map((run) => run.metrics[name] ?? null))])),
    runs: runResults,
  };
  const path = await writeResult(resultsDir, result);
  return { result, path, comparison: compareResults(result, previous) };
}

function newRunId(at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").toLowerCase();
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}
