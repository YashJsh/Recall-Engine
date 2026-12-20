import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary } from "../metrics/index.js";
import type { Split, SplitSelection } from "./datasets.js";

export interface CaseResult {
  id: string;
  split: Split;
  input: unknown;
  expected: unknown;
  actual: unknown;
  pass: boolean;
}

export interface RunResult {
  runIndex: number;
  runId: string;
  tenant: string;
  /** Null where the metric is undefined for this run (e.g. no case had relevant items). */
  metrics: Record<string, number | null>;
  cases: CaseResult[];
  /** Eval-specific data beyond metrics (e.g. a settings sweep). */
  extras?: unknown;
}

export interface EvalResultFile {
  eval: string;
  /** ID of this invocation; each repetition has its own runId and tenant. */
  id: string;
  createdAt: string;
  gitSha: string;
  /** True when the working tree had uncommitted changes. */
  gitDirty: boolean;
  split: SplitSelection;
  dataset: { name: string; version: string; hash: string; released: boolean };
  models: {
    judge: { baseUrl: string; model: string } | null;
    /**
     * The engine's LLM (extraction, comparison), from RECALL_LLM_BASE_URL / RECALL_LLM_MODEL or the
     * engine defaults. Older results hold the bare GROQ_MODEL string, or null for the default.
     */
    extractor: { baseUrl: string; model: string } | string | null;
  };
  /** Engine options the eval set, plus RECALL_* environment variables (never the API key); unset ones use engine defaults. */
  engineConfig: { options: Record<string, unknown>; env: Record<string, string> };
  metrics: Record<string, RunSummary | null>;
  runs: RunResult[];
}

export interface MetricChange {
  name: string;
  current: number | null;
  previous: number | null;
  change: number | null;
}

export type ResultComparison =
  | { comparable: true; previousFile: string; metrics: MetricChange[] }
  | { comparable: false; previousFile: string | null; reason: string };

/**
 * `<date>-<HHMM>-<eval>-<split>.json` (UTC). The time keeps same-day runs from overwriting each other;
 * the split keeps dev and heldout apart. Older files are `<date>-<eval>-<split>.json`.
 */
export function resultFileName(result: Pick<EvalResultFile, "createdAt" | "eval" | "split">): string {
  return `${result.createdAt.slice(0, 10)}-${result.createdAt.slice(11, 13)}${result.createdAt.slice(14, 16)}-${result.eval}-${result.split}.json`;
}

export async function writeResult(resultsDir: string, result: EvalResultFile): Promise<string> {
  await mkdir(resultsDir, { recursive: true });
  const path = join(resultsDir, resultFileName(result));
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
  return path;
}

/** The newest earlier result for the same eval and split, or null. */
export async function findPreviousResult(
  resultsDir: string,
  evalName: string,
  split: SplitSelection,
): Promise<{ file: string; result: EvalResultFile } | null> {
  let files: string[];
  try {
    files = await readdir(resultsDir);
  } catch {
    return null;
  }
  const suffix = `-${evalName}-${split}.json`;
  const candidates: Array<{ file: string; result: EvalResultFile }> = [];
  for (const file of files.filter((name) => /^\d{4}-\d{2}-\d{2}-/.test(name) && name.endsWith(suffix))) {
    const result = JSON.parse(await readFile(join(resultsDir, file), "utf8")) as EvalResultFile;
    if (result.eval === evalName && result.split === split) candidates.push({ file, result });
  }
  candidates.sort((a, b) => b.result.createdAt.localeCompare(a.result.createdAt));
  return candidates[0] ?? null;
}

/** Metric-by-metric change from `previous`. Refuses to compare across dataset versions or contents. */
export function compareResults(
  current: EvalResultFile,
  previous: { file: string; result: EvalResultFile } | null,
): ResultComparison {
  if (!previous) return { comparable: false, previousFile: null, reason: "no previous result" };
  const before = previous.result.dataset;
  const now = current.dataset;
  if (before.name !== now.name || before.version !== now.version) {
    return {
      comparable: false,
      previousFile: previous.file,
      reason: `dataset changed from ${before.name}/${before.version} to ${now.name}/${now.version}; scores are only comparable within one version`,
    };
  }
  if (before.hash !== now.hash) {
    return {
      comparable: false,
      previousFile: previous.file,
      reason: `dataset ${now.name}/${now.version} content changed (unreleased draft edited); scores are not comparable`,
    };
  }
  const names = [...new Set([...Object.keys(current.metrics), ...Object.keys(previous.result.metrics)])].sort();
  return {
    comparable: true,
    previousFile: previous.file,
    metrics: names.map((name) => {
      const currentMean = current.metrics[name]?.mean ?? null;
      const previousMean = previous.result.metrics[name]?.mean ?? null;
      return {
        name,
        current: currentMean,
        previous: previousMean,
        change: currentMean !== null && previousMean !== null ? currentMean - previousMean : null,
      };
    }),
  };
}

/** A plain-text table: metric, mean ± spread, previous mean, change. */
export function formatSummary(result: EvalResultFile, comparison: ResultComparison): string {
  const previousByName = new Map(comparison.comparable ? comparison.metrics.map((m) => [m.name, m]) : []);
  const rows = Object.entries(result.metrics).sort(([a], [b]) => a.localeCompare(b)).map(([name, summary]) => {
    const change = previousByName.get(name);
    return [
      name,
      summary ? `${format(summary.mean)} ± ${format(summary.spread)}` : "n/a",
      change?.previous !== undefined && change.previous !== null ? format(change.previous) : "-",
      change?.change !== undefined && change.change !== null ? signed(change.change) : "-",
    ];
  });
  const header = ["metric", "mean ± spread", "previous", "change"];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: string[]) => cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ");
  const passed = result.runs.flatMap((run) => run.cases).filter((c) => c.pass).length;
  const total = result.runs.flatMap((run) => run.cases).length;
  return [
    `${result.eval} · dataset ${result.dataset.name}/${result.dataset.version}${result.dataset.released ? "" : " (unreleased)"} · split ${result.split} · ${result.runs.length} run(s) · ${passed}/${total} cases passed`,
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.map(line),
    comparison.comparable ? `compared with ${comparison.previousFile}` : `no comparison: ${comparison.reason}`,
  ].join("\n");
}

function format(value: number): string {
  return value.toFixed(3);
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(3)}`;
}

export function gitState(cwd: string): { sha: string; dirty: boolean } {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).trim();
    return { sha, dirty: status !== "" };
  } catch {
    return { sha: "unknown", dirty: false };
  }
}
