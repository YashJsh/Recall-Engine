import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Split } from "../harness/datasets.js";
import type { CaseResult, EvalResultFile } from "../harness/results.js";
import type { EvalDefinition } from "../harness/run-eval.js";
import { mean, recallAtK, reciprocalRank } from "../metrics/index.js";

/**
 * Retrieval eval: seeds hand-written memories directly (no extraction), then asks each query and
 * checks that the labeled memories rank near the top and reach the prompt under the engine's real
 * top-k and score threshold. Scored by code only and deterministic, so one run is enough.
 */

export type MemoryKind = "fact" | "event";
export const KINDS: readonly MemoryKind[] = ["fact", "event"];
const KIND_LABEL: Record<MemoryKind, string> = { fact: "facts", event: "episodes" };

/** The category each old dataset label is saved as. */
const CATEGORY_OF_LABEL = {
  profile: "identity_personal_life",
  preference: "preferences_beliefs",
  project_fact: "projects_instructions",
} as const;

export interface SeedMemory {
  id: string;
  kind: MemoryKind;
  content: string;
  /** Facts only. The datasets still use the old three categories; see CATEGORY_OF_LABEL. */
  category?: keyof typeof CATEGORY_OF_LABEL;
  /** Events only: YYYY-MM-DD. */
  occurredAt?: string;
}

export interface RetrievalCase {
  id: string;
  query: string;
  /** Dataset IDs of the memories this query must return. Empty: nothing should reach the prompt. */
  expected: string[];
  tags?: string[];
}

export interface RankedHit {
  id: string;
  score: number;
}

/** What one query returned: the full ranking (no threshold) and what reached the prompt. */
export interface QueryObservation {
  id: string;
  split: Split;
  query: string;
  expected: string[];
  tags: string[];
  ranking: Record<MemoryKind, RankedHit[]>;
  prompt: Record<MemoryKind, string[]>;
}

export interface MissedMemory {
  id: string;
  kind: MemoryKind;
  /** 1-based rank in the full ranking, or null when it wasn't returned at all. */
  rank: number | null;
  score: number | null;
}

/** Full rankings are fetched with this limit; it must exceed the number of seeded memories. */
const RANKING_LIMIT = 100;
export const SWEEP_TOP_KS = [1, 2, 3, 4, 5, 6, 8, 10] as const;
export const SWEEP_THRESHOLDS = [0, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8] as const;

/** Splits a query's expected IDs by memory kind. */
function expectedOfKind(observation: QueryObservation, kindOf: ReadonlyMap<string, MemoryKind>, kind: MemoryKind): string[] {
  return observation.expected.filter((id) => kindOf.get(id) === kind);
}

/**
 * Recall@3, Recall@5, MRR and reached-prompt per kind and overall ("all" averages every query/kind
 * pair that has expected memories), average prompt size per kind, and the share of negative
 * queries (nothing expected) that put nothing in the prompt.
 */
export function scoreRetrieval(
  observations: readonly QueryObservation[],
  kindOf: ReadonlyMap<string, MemoryKind>,
): Record<string, number | null> {
  const perPair: Record<"recall@3" | "recall@5" | "mrr" | "reachedPrompt", Record<MemoryKind | "all", Array<number | null>>> = {
    "recall@3": { fact: [], event: [], all: [] },
    "recall@5": { fact: [], event: [], all: [] },
    mrr: { fact: [], event: [], all: [] },
    reachedPrompt: { fact: [], event: [], all: [] },
  };
  for (const observation of observations) {
    for (const kind of KINDS) {
      const relevant = expectedOfKind(observation, kindOf, kind);
      if (relevant.length === 0) continue;
      const ranked = observation.ranking[kind].map((hit) => hit.id);
      const values = {
        "recall@3": recallAtK(ranked, relevant, 3),
        "recall@5": recallAtK(ranked, relevant, 5),
        mrr: reciprocalRank(ranked, relevant),
        reachedPrompt: relevant.filter((id) => observation.prompt[kind].includes(id)).length / relevant.length,
      };
      for (const [metric, value] of Object.entries(values) as Array<[keyof typeof perPair, number | null]>) {
        perPair[metric][kind].push(value);
        perPair[metric].all.push(value);
      }
    }
  }

  const metrics: Record<string, number | null> = {};
  for (const [metric, byKind] of Object.entries(perPair)) {
    for (const kind of KINDS) metrics[`${metric}/${KIND_LABEL[kind]}`] = mean(byKind[kind]);
    metrics[`${metric}/all`] = mean(byKind.all);
  }
  for (const kind of KINDS) {
    metrics[`promptSize/${KIND_LABEL[kind]}`] = mean(observations.map((o) => o.prompt[kind].length));
  }
  const negatives = observations.filter((o) => o.expected.length === 0);
  metrics.negativesClean = mean(negatives.map((o) => (o.prompt.fact.length + o.prompt.event.length === 0 ? 1 : 0)));
  return metrics;
}

/** Expected memories that didn't reach the prompt, with where they ranked. */
export function missedMemories(observation: QueryObservation, kindOf: ReadonlyMap<string, MemoryKind>): MissedMemory[] {
  return observation.expected.flatMap((id) => {
    const kind = kindOf.get(id);
    if (!kind || observation.prompt[kind].includes(id)) return [];
    const index = observation.ranking[kind].findIndex((hit) => hit.id === id);
    return [{ id, kind, rank: index === -1 ? null : index + 1, score: index === -1 ? null : observation.ranking[kind][index]!.score }];
  });
}

/** Passes when every expected memory reached the prompt; a negative query passes with an empty prompt. */
export function caseResult(observation: QueryObservation, kindOf: ReadonlyMap<string, MemoryKind>): CaseResult {
  const missed = missedMemories(observation, kindOf);
  const inPrompt = [...observation.prompt.fact, ...observation.prompt.event];
  return {
    id: observation.id,
    split: observation.split,
    input: { query: observation.query, tags: observation.tags },
    expected: observation.expected,
    actual: {
      prompt: inPrompt,
      unexpectedInPrompt: inPrompt.filter((id) => !observation.expected.includes(id)),
      missed,
    },
    pass: observation.expected.length === 0 ? inPrompt.length === 0 : missed.length === 0,
  };
}

export interface SweepRow {
  topK: number;
  threshold: number;
  /** Mean share of expected memories in the simulated prompt, over queries expecting this kind. */
  recall: number | null;
  /** Mean memories of this kind in the simulated prompt, over all queries. */
  promptSize: number;
}

export interface KindSweep {
  rows: SweepRow[];
  current: { recall: number | null; promptSize: number };
  /** Highest recall whose prompt size is no bigger than the current settings'. */
  recommended: SweepRow | null;
}

/**
 * Replays every top-k × threshold pair offline from the full rankings. Equivalent to the engine:
 * it takes the top k hits, then drops those below the threshold.
 */
export function sweepKind(
  observations: readonly QueryObservation[],
  kindOf: ReadonlyMap<string, MemoryKind>,
  kind: MemoryKind,
  current: { recall: number | null; promptSize: number },
): KindSweep {
  const rows: SweepRow[] = [];
  for (const threshold of SWEEP_THRESHOLDS) {
    for (const topK of SWEEP_TOP_KS) {
      const recalls: Array<number | null> = [];
      const sizes: number[] = [];
      for (const observation of observations) {
        const prompt = observation.ranking[kind].slice(0, topK).filter((hit) => hit.score >= threshold).map((hit) => hit.id);
        sizes.push(prompt.length);
        const relevant = expectedOfKind(observation, kindOf, kind);
        if (relevant.length > 0) recalls.push(relevant.filter((id) => prompt.includes(id)).length / relevant.length);
      }
      rows.push({ topK, threshold, recall: mean(recalls), promptSize: mean(sizes) ?? 0 });
    }
  }
  const affordable = rows.filter((row) => row.recall !== null && row.promptSize <= current.promptSize + 1e-9);
  affordable.sort((a, b) => (b.recall! - a.recall!) || (a.promptSize - b.promptSize) || (b.threshold - a.threshold) || (a.topK - b.topK));
  return { rows, current, recommended: affordable[0] ?? null };
}

function formatSweep(kind: MemoryKind, sweep: KindSweep): string {
  const cell = (row: SweepRow) => `${row.recall === null ? " n/a" : row.recall.toFixed(2)}/${row.promptSize.toFixed(1)}`;
  const isRecommended = (row: SweepRow) =>
    row.topK === sweep.recommended?.topK && row.threshold === sweep.recommended.threshold;
  const header = ["thr\\k", ...SWEEP_TOP_KS.map(String)];
  const lines = SWEEP_THRESHOLDS.map((threshold) => [
    threshold.toFixed(2),
    ...SWEEP_TOP_KS.map((topK) => {
      const row = sweep.rows.find((r) => r.topK === topK && r.threshold === threshold)!;
      return `${cell(row)}${isRecommended(row) ? "*" : ""}`;
    }),
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...lines.map((line) => line[column]!.length)));
  const render = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  const current = `current settings: recall ${sweep.current.recall?.toFixed(3) ?? "n/a"}, prompt size ${sweep.current.promptSize.toFixed(2)}`;
  const recommended = sweep.recommended
    ? `recommended: topK ${sweep.recommended.topK}, threshold ${sweep.recommended.threshold} → recall ${sweep.recommended.recall?.toFixed(3)}, prompt size ${sweep.recommended.promptSize.toFixed(2)}`
    : "recommended: none (no query expects this kind)";
  return [
    `${KIND_LABEL[kind]} sweep (cells: recall/avg memories in prompt; * = recommended)`,
    render(header),
    ...lines.map(render),
    current,
    recommended,
  ].join("\n");
}

async function readMemories(dir: string): Promise<SeedMemory[]> {
  return JSON.parse(await readFile(join(dir, "memories.json"), "utf8")) as SeedMemory[];
}

export const retrievalEval: EvalDefinition<RetrievalCase> = {
  name: "retrieval",
  dataset: "retrieval",
  // v2 is the final benchmark, run only with --dataset-version v2 once open issues are fixed.
  datasetVersion: "v1",
  defaultRuns: 1,
  flags: { sweep: { type: "boolean", description: "print a topK × score threshold grid and recommended settings" } },

  async run({ engine, scope, cases, dataset }) {
    const userScope = { tenantId: scope.tenantId, userId: scope.userId };
    const memories = await readMemories(dataset.dir);
    if (memories.length >= RANKING_LIMIT) throw new Error(`retrieval dataset must have fewer than ${RANKING_LIMIT} memories`);
    const kindOf = new Map(memories.map((memory) => [memory.id, memory.kind]));

    // Seed: one source message per memory, then save each memory directly (no extraction).
    const seedConversation = await engine.conversations.create(scope, "retrieval eval: memories");
    const { appended } = await engine.conversations.appendMessages(
      scope,
      seedConversation.id,
      memories.map((memory) => ({ role: "user" as const, content: memory.content })),
    );
    if (appended.length !== memories.length) throw new Error("retrieval dataset has duplicate memory contents");
    const datasetIdOf = new Map<string, string>();
    for (const [index, memory] of memories.entries()) {
      const source = { sourceConversationId: seedConversation.id, sourceMessageId: appended[index]!.id };
      if (memory.kind === "fact") {
        const saved = await engine.semanticMemory.saveFact({
          scope: userScope, content: memory.content, category: CATEGORY_OF_LABEL[memory.category ?? "profile"], ...source,
        });
        datasetIdOf.set(saved.id, memory.id);
      } else {
        const saved = await engine.episodicMemory.saveEvent({
          scope: userScope, content: memory.content, occurredAt: memory.occurredAt ? new Date(memory.occurredAt) : null, ...source,
        });
        if (saved.status !== "saved") throw new Error(`episode ${memory.id} was not saved: it duplicates ${saved.existingEpisode.id}`);
        datasetIdOf.set(saved.episode.id, memory.id);
      }
    }
    const toDatasetId = (id: string) => datasetIdOf.get(id) ?? id;

    // Query: full rankings for rank/score and the sweep; save turn and recall for what reaches
    // the prompt under the engine's real top-k and score threshold.
    const queryConversation = await engine.conversations.create(scope, "retrieval eval: queries");
    const observations: QueryObservation[] = [];
    for (const testCase of cases) {
      const [facts, episodes, recalled] = await Promise.all([
        engine.semanticMemory.retrieve(userScope, testCase.query, { limit: RANKING_LIMIT }),
        engine.episodicMemory.retrieve(userScope, testCase.query, { limit: RANKING_LIMIT }),
        engine.conversations.saveTurnAndRecall(scope, queryConversation.id, [{ role: "user", content: testCase.query }]),
      ]);
      observations.push({
        id: testCase.id,
        split: testCase.split,
        query: testCase.query,
        expected: testCase.expected,
        tags: testCase.tags ?? [],
        ranking: {
          fact: facts.map((hit) => ({ id: toDatasetId(hit.semanticMemoryId), score: hit.score })),
          event: episodes.map((hit) => ({ id: toDatasetId(hit.episodeId), score: hit.score })),
        },
        prompt: {
          fact: recalled.semanticMemories.map((hit) => toDatasetId(hit.semanticMemoryId)),
          event: recalled.episodes.map((hit) => toDatasetId(hit.episodeId)),
        },
      });
    }

    const metrics = scoreRetrieval(observations, kindOf);
    const sweep = Object.fromEntries(KINDS.map((kind) => [kind, sweepKind(observations, kindOf, kind, {
      recall: metrics[`reachedPrompt/${KIND_LABEL[kind]}`] ?? null,
      promptSize: metrics[`promptSize/${KIND_LABEL[kind]}`] ?? 0,
    })]));
    return {
      metrics,
      cases: observations.map((observation) => caseResult(observation, kindOf)),
      extras: { sweep },
    };
  },

  report(result: EvalResultFile, flags) {
    const run = result.runs[0];
    if (!run) return "";
    const lines: string[] = ["missed (expected memories that didn't reach the prompt):"];
    for (const testCase of run.cases) {
      const actual = testCase.actual as { missed: MissedMemory[]; unexpectedInPrompt: string[] };
      for (const miss of actual.missed) {
        lines.push(`  ${testCase.id}: ${miss.id} (${miss.kind}) rank ${miss.rank ?? "-"} score ${miss.score?.toFixed(3) ?? "-"}`);
      }
      if ((testCase.expected as string[]).length === 0 && actual.unexpectedInPrompt.length > 0) {
        lines.push(`  ${testCase.id}: negative query put ${actual.unexpectedInPrompt.join(", ")} in the prompt`);
      }
    }
    if (lines.length === 1) lines.push("  none");
    if (flags.sweep) {
      const sweep = (run.extras as { sweep: Record<MemoryKind, KindSweep> } | undefined)?.sweep;
      if (sweep) for (const kind of KINDS) lines.push("", formatSweep(kind, sweep[kind]));
    }
    return lines.join("\n");
  },
};
