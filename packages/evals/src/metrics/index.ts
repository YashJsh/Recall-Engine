/**
 * Scoring functions. All pure: same inputs, same outputs, no I/O.
 *
 * Edge-case conventions, chosen so a case is never rewarded for doing nothing when there was
 * something to do, and never punished when there was nothing to do:
 * - Set metrics: an empty denominator scores 1 (no output means no wrong output; nothing expected
 *   means nothing missed). F1 is 0 whenever precision or recall is 0.
 * - Ranking metrics (Recall@k, reciprocal rank) are undefined with no relevant items and return
 *   null; averages skip nulls.
 */

export interface SetScores {
  precision: number;
  recall: number;
  f1: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
}

/** Precision, recall and F1 of `actual` against `expected`, compared as sets of IDs. */
export function precisionRecallF1(expected: Iterable<string>, actual: Iterable<string>): SetScores {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  let truePositives = 0;
  for (const item of actualSet) if (expectedSet.has(item)) truePositives += 1;
  const falsePositives = actualSet.size - truePositives;
  const falseNegatives = expectedSet.size - truePositives;
  const precision = actualSet.size === 0 ? 1 : truePositives / actualSet.size;
  const recall = expectedSet.size === 0 ? 1 : truePositives / expectedSet.size;
  return { precision, recall, f1: f1Score(precision, recall), truePositives, falsePositives, falseNegatives };
}

/** Harmonic mean of precision and recall; 0 when either is 0. */
export function f1Score(precision: number, recall: number): number {
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

/** Share of the relevant IDs found in the first `k` ranked IDs. Null when nothing is relevant. */
export function recallAtK(ranked: readonly string[], relevant: Iterable<string>, k: number): number | null {
  if (!Number.isInteger(k) || k < 1) throw new Error("k must be a positive integer");
  const relevantSet = new Set(relevant);
  if (relevantSet.size === 0) return null;
  const top = new Set(ranked.slice(0, k));
  let found = 0;
  for (const item of relevantSet) if (top.has(item)) found += 1;
  return found / relevantSet.size;
}

/** 1 / rank of the first relevant ID (0 if none is ranked). Null when nothing is relevant. */
export function reciprocalRank(ranked: readonly string[], relevant: Iterable<string>): number | null {
  const relevantSet = new Set(relevant);
  if (relevantSet.size === 0) return null;
  const index = ranked.findIndex((item) => relevantSet.has(item));
  return index === -1 ? 0 : 1 / (index + 1);
}

/** Mean reciprocal rank over cases; cases with no relevant items (null) are skipped. */
export function meanReciprocalRank(reciprocalRanks: ReadonlyArray<number | null>): number | null {
  return mean(reciprocalRanks);
}

/** Mean of the non-null values, or null when there are none. */
export function mean(values: ReadonlyArray<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return null;
  return present.reduce((sum, value) => sum + value, 0) / present.length;
}

/** Nearest-rank percentile (`p` in 0–100) of the values, or null when there are none. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error("p must be between 0 and 100");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}

export function p50(values: readonly number[]): number | null {
  return percentile(values, 50);
}

export function p95(values: readonly number[]): number | null {
  return percentile(values, 95);
}

export interface RunSummary {
  mean: number;
  /** Sample standard deviation across runs; 0 for a single run. */
  spread: number;
  min: number;
  max: number;
  /** Each run's value, in run order; null where a run didn't produce it. */
  perRun: Array<number | null>;
}

/** Mean ± spread of one metric across repeated runs. Null when no run produced the metric. */
export function summarizeRuns(perRun: ReadonlyArray<number | null>): RunSummary | null {
  const values = perRun.filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.length < 2
    ? 0
    : values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return {
    mean: average,
    spread: Math.sqrt(variance),
    min: Math.min(...values),
    max: Math.max(...values),
    perRun: [...perRun],
  };
}
