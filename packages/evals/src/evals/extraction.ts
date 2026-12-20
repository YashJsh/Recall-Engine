import type { RecallAutomaticSemanticMemoryResult, RecallPendingExtractionResult, RecallSemanticFactCandidate } from "@recall/engine";
import type { Split } from "../harness/datasets.js";
import type { CaseResult, EvalResultFile } from "../harness/results.js";
import type { EvalDefinition } from "../harness/run-eval.js";
import { JudgeError, type Judge } from "../judges/judge.js";
import { f1Score } from "../metrics/index.js";

/**
 * Extraction eval: replays each labeled message through the real pipeline (appendMessages with the
 * message's historical date, then processPendingExtractions) and checks what got saved against the
 * labels: the right memories, with the right kind and date, and nothing saved for messages that
 * should be skipped. Each case gets its own user, so cases can't dedupe or supersede each other.
 */

export type MemoryKind = "fact" | "event";

export interface ExpectedMemory {
  kind: MemoryKind;
  content: string;
  /** Facts only. */
  category?: string;
  /** Events: the exact date (YYYY-MM-DD)… */
  occurredAt?: string;
  /** …or an inclusive range for vague dates ("last month"). */
  occurredBetween?: [string, string];
  /** A reasonable extra: not a miss when absent, not junk when present. */
  optional?: boolean;
}

export interface ExtractionCase {
  id: string;
  /** The date the target message was written (YYYY-MM-DD). It is sent at midday UTC. */
  writtenAt: string;
  /** Earlier messages in the conversation, oldest first. */
  context?: Array<{ role: "user" | "assistant"; content: string }>;
  /** The target message: the user message being extracted from. */
  message: string;
  /** What should end up saved. Empty for messages that should save nothing. */
  expected: ExpectedMemory[];
  /** Why nothing should be saved (only when `expected` is empty). */
  skip?: string;
  tags?: string[];
}

/** A memory the engine saved from the target message. */
export interface ActualMemory {
  kind: MemoryKind;
  content: string;
  category: string | null;
  occurredAt: string | null;
  /** The extractor's score for it, when its candidate could be found. */
  durability: number | null;
}

/** Everything the extractor returned for the target message, saved or not. */
export interface ExtractedCandidate {
  content: string;
  kind: string;
  category: string;
  durability: number;
  occurredAt: string | null;
  /** "saved", or the engine's skip reason (e.g. "low_durability", "not_a_fact"). */
  outcome: string;
}

export interface MemoryPair {
  expected: number;
  actual: number;
  by: "exact" | "judge";
}

export interface JudgeVerdictRecord {
  expected: string;
  actual: string;
  verdict: "CORRECT" | "WRONG" | "ERROR";
  /** The judge's raw reply, or the error message. */
  detail: string;
}

export interface CaseObservation {
  id: string;
  split: Split;
  testCase: ExtractionCase;
  saved: ActualMemory[];
  extracted: ExtractedCandidate[];
  pairs: MemoryPair[];
  verdicts: JudgeVerdictRecord[];
}

export interface CaseScore {
  /** True when any judge call failed: the case is left out of every metric. */
  judgeError: boolean;
  saved: number;
  /** Saved memories paired with an expected one (required or optional). */
  pairedSaved: number;
  required: number;
  pairedRequired: number;
  kindChecks: boolean[];
  categoryChecks: boolean[];
  dateChecks: boolean[];
  /** Skip cases only: nothing was saved. */
  skipClean: boolean | null;
  pass: boolean;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Lowercase, punctuation stripped, whitespace collapsed. */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Whether an event's saved date matches the label (exact day, or inside the range). */
export function dateMatches(expected: ExpectedMemory, actual: string | null): boolean {
  if (actual === null) return false;
  if (expected.occurredBetween) return actual >= expected.occurredBetween[0] && actual <= expected.occurredBetween[1];
  return actual === expected.occurredAt;
}

export function judgeQuestion(testCase: Pick<ExtractionCase, "writtenAt" | "message">): string {
  return [
    `A memory system saved a memory from this user message (written on ${testCase.writtenAt}): ${JSON.stringify(testCase.message)}`,
    "Do the expected and actual memories state the same fact or event about the user?",
    "Ignore wording, and ignore differences in dates (dates are checked separately).",
  ].join("\n");
}

/**
 * Pairs expected and saved memories one-to-one: normalized exact text first, then the judge for
 * what's left (required labels before optional ones, same-kind memories tried first). Every judge
 * call is recorded, so verdicts can be hand-checked.
 */
export async function pairMemories(
  testCase: ExtractionCase,
  saved: readonly ActualMemory[],
  judge: Judge | null,
): Promise<{ pairs: MemoryPair[]; verdicts: JudgeVerdictRecord[] }> {
  const pairs: MemoryPair[] = [];
  const verdicts: JudgeVerdictRecord[] = [];
  const freeActual = new Set(saved.map((_, index) => index));
  const order = testCase.expected
    .map((memory, index) => ({ memory, index }))
    .sort((a, b) => Number(Boolean(a.memory.optional)) - Number(Boolean(b.memory.optional)));
  const unpaired: typeof order = [];

  for (const entry of order) {
    const match = [...freeActual].find((index) => normalizeText(saved[index]!.content) === normalizeText(entry.memory.content));
    if (match === undefined) {
      unpaired.push(entry);
      continue;
    }
    pairs.push({ expected: entry.index, actual: match, by: "exact" });
    freeActual.delete(match);
  }

  for (const entry of unpaired) {
    if (!judge || freeActual.size === 0) continue;
    const candidates = [...freeActual].sort((a, b) =>
      Number(saved[a]!.kind !== entry.memory.kind) - Number(saved[b]!.kind !== entry.memory.kind));
    for (const index of candidates) {
      const actual = saved[index]!;
      try {
        const result = await judge.judge(judgeQuestion(testCase), entry.memory.content, actual.content);
        verdicts.push({ expected: entry.memory.content, actual: actual.content, verdict: result.verdict, detail: result.raw });
        if (result.verdict === "CORRECT") {
          pairs.push({ expected: entry.index, actual: index, by: "judge" });
          freeActual.delete(index);
          break;
        }
      } catch (error) {
        if (!(error instanceof JudgeError)) throw error;
        verdicts.push({ expected: entry.memory.content, actual: actual.content, verdict: "ERROR", detail: error.message });
      }
    }
  }
  return { pairs, verdicts };
}

export function scoreCase(observation: CaseObservation): CaseScore {
  const { testCase, saved, pairs } = observation;
  const required = testCase.expected.filter((memory) => !memory.optional).length;
  const pairedRequired = pairs.filter((pair) => !testCase.expected[pair.expected]!.optional).length;
  const kindChecks: boolean[] = [];
  const categoryChecks: boolean[] = [];
  const dateChecks: boolean[] = [];
  for (const pair of pairs) {
    const expected = testCase.expected[pair.expected]!;
    const actual = saved[pair.actual]!;
    kindChecks.push(expected.kind === actual.kind);
    if (expected.kind === "fact" && actual.kind === "fact" && expected.category) categoryChecks.push(expected.category === actual.category);
    if (expected.kind === "event" && actual.kind === "event") dateChecks.push(dateMatches(expected, actual.occurredAt));
  }
  const skipClean = testCase.expected.length === 0 ? saved.length === 0 : null;
  return {
    judgeError: observation.verdicts.some((verdict) => verdict.verdict === "ERROR"),
    saved: saved.length,
    pairedSaved: pairs.length,
    required,
    pairedRequired,
    kindChecks,
    categoryChecks,
    dateChecks,
    skipClean,
    // Category is reported but not required: preference vs profile is often a judgment call.
    pass: pairedRequired === required && pairs.length === saved.length && kindChecks.every(Boolean) && dateChecks.every(Boolean),
  };
}

const share = (checks: boolean[]) => (checks.length === 0 ? null : checks.filter(Boolean).length / checks.length);

/**
 * Micro-averaged over cases (counts summed first): precision = saved memories that match a label,
 * recall = required labels that were saved. Kind, category and date accuracy are over matched
 * pairs; skip accuracy over cases that should save nothing. Cases with a judge error are excluded.
 */
export function scoreExtraction(scores: readonly CaseScore[]): Record<string, number | null> {
  const scored = scores.filter((score) => !score.judgeError);
  const sum = (pick: (score: CaseScore) => number) => scored.reduce((total, score) => total + pick(score), 0);
  const saved = sum((s) => s.saved);
  const required = sum((s) => s.required);
  const precision = saved === 0 ? null : sum((s) => s.pairedSaved) / saved;
  const recall = required === 0 ? null : sum((s) => s.pairedRequired) / required;
  return {
    precision,
    recall,
    f1: precision === null || recall === null ? null : f1Score(precision, recall),
    kindAccuracy: share(scored.flatMap((s) => s.kindChecks)),
    categoryAccuracy: share(scored.flatMap((s) => s.categoryChecks)),
    dateAccuracy: share(scored.flatMap((s) => s.dateChecks)),
    skipAccuracy: share(scored.flatMap((s) => (s.skipClean === null ? [] : [s.skipClean]))),
    casePassRate: share(scored.map((s) => s.pass)),
    judgeErrors: scores.length - scored.length,
  };
}

export function caseResult(observation: CaseObservation, score: CaseScore): CaseResult {
  const { testCase, saved, pairs } = observation;
  const pairOfActual = new Map(pairs.map((pair) => [pair.actual, pair]));
  const pairedExpected = new Set(pairs.map((pair) => pair.expected));
  return {
    id: observation.id,
    split: observation.split,
    input: { writtenAt: testCase.writtenAt, context: testCase.context ?? [], message: testCase.message, tags: testCase.tags ?? [] },
    expected: testCase.skip ? { skip: testCase.skip } : testCase.expected,
    actual: {
      saved: saved.map((memory, index) => {
        const pair = pairOfActual.get(index);
        return { ...memory, matchedExpected: pair?.expected ?? null, matchedBy: pair?.by ?? null };
      }),
      missed: testCase.expected.flatMap((memory, index) => (memory.optional || pairedExpected.has(index) ? [] : [index])),
      extracted: observation.extracted,
      judgeVerdicts: observation.verdicts,
      judgeError: score.judgeError,
    },
    pass: score.pass,
  };
}

const isoDate = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);

function toCandidate(candidate: RecallSemanticFactCandidate, outcome: string): ExtractedCandidate {
  return {
    content: candidate.content,
    kind: candidate.kind,
    category: candidate.category,
    durability: candidate.durability,
    occurredAt: isoDate(candidate.occurredAt),
    outcome,
  };
}

/** What the pipeline extracted and saved from one message, from its extraction results. */
export function collectForMessage(
  results: readonly RecallAutomaticSemanticMemoryResult[],
  messageId: string,
): { saved: ActualMemory[]; extracted: ExtractedCandidate[] } {
  const extracted: ExtractedCandidate[] = [];
  const saved: ActualMemory[] = [];
  for (const result of results) {
    const candidates = result.extracted.filter((candidate) => candidate.sourceMessageId === messageId);
    const durabilityOf = (kind: string, content: string) =>
      candidates.find((candidate) => candidate.kind === kind && candidate.content === content)?.durability ?? null;
    // Matched by value: the engine may copy candidates between `extracted` and `skipped`.
    const reasonOf = (candidate: RecallSemanticFactCandidate) => result.skipped.find(({ candidate: skipped }) =>
      skipped.sourceMessageId === candidate.sourceMessageId && skipped.kind === candidate.kind && skipped.content === candidate.content)?.reason;
    for (const candidate of candidates) extracted.push(toCandidate(candidate, reasonOf(candidate) ?? "saved"));
    for (const fact of result.saved) {
      if (fact.sourceMessageId !== messageId) continue;
      saved.push({ kind: "fact", content: fact.content, category: fact.category, occurredAt: null, durability: durabilityOf("fact", fact.content) });
    }
    for (const episode of result.savedEpisodes) {
      if (episode.sourceMessageId !== messageId) continue;
      saved.push({
        kind: "event", content: episode.content, category: null, occurredAt: isoDate(episode.occurredAt), durability: durabilityOf("event", episode.content),
      });
    }
  }
  return { saved, extracted };
}

const EXTRACTION_ATTEMPTS = 8;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Groq's per-day quota message ("requests per day (RPD)", "tokens per day (TPD)"). */
const DAILY_LIMIT_PATTERN = /per day \((RPD|TPD)\)/;

/**
 * Runs pending extraction until nothing is left. A failed batch (usually a rate limit, HTTP 429) stays pending,
 * so it is simply run again after a wait; results from every attempt are kept.
 */
async function extractAllPending(
  runPending: () => Promise<RecallPendingExtractionResult>,
  log: (line: string) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<RecallAutomaticSemanticMemoryResult[]> {
  const results: RecallAutomaticSemanticMemoryResult[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await runPending();
    results.push(...outcome.processed.map((batch) => batch.result));
    if (outcome.failed.length === 0) return results;
    const error = outcome.failed[0]!.error;
    // A daily quota won't recover by waiting minutes: stop now instead of burning the retries.
    if (DAILY_LIMIT_PATTERN.test(error)) throw new Error(`extractor hit its daily request limit: ${error.slice(0, 300)}`);
    if (attempt >= EXTRACTION_ATTEMPTS) throw new Error(`extraction kept failing after ${attempt} attempts: ${error}`);
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
    log(`  extraction failed (${error.slice(0, 120)}), retrying in ${Math.round(delay / 1000)}s`);
    await sleep(delay);
  }
}

/** The case's messages, oldest first, ending with the target at midday UTC on its written date. */
export function caseMessages(testCase: ExtractionCase): Array<{ role: "user" | "assistant"; content: string; createdAt: Date }> {
  if (!DATE_PATTERN.test(testCase.writtenAt)) throw new Error(`case ${testCase.id}: writtenAt must be YYYY-MM-DD`);
  const target = new Date(`${testCase.writtenAt}T12:00:00.000Z`);
  const context = testCase.context ?? [];
  return [
    ...context.map((message, index) => ({ ...message, createdAt: new Date(target.getTime() - (context.length - index) * 60_000) })),
    { role: "user" as const, content: testCase.message, createdAt: target },
  ];
}

export const extractionEval: EvalDefinition<ExtractionCase> = {
  name: "extraction",
  dataset: "extraction",
  usesJudge: true,
  defaultRuns: 3,
  flags: { verdicts: { type: "boolean", description: "print every judge verdict (for hand-checking the judge)" } },

  async run({ engine, tenant, cases, judge, runIndex, log }) {
    const observations: CaseObservation[] = [];
    for (const [index, testCase] of cases.entries()) {
      // A user per case: facts from other cases can't be deduped against or superseded.
      const scope = await engine.identities.ensureScope({
        tenant, userExternalId: `eval-user-${testCase.id}`, sessionExternalId: `eval-session-${testCase.id}`,
      });
      const conversation = await engine.conversations.create(scope, `extraction eval: ${testCase.id}`);
      const messages = caseMessages(testCase);
      const { appended } = await engine.conversations.appendMessages(scope, conversation.id, messages);
      const target = appended.at(-1);
      if (appended.length !== messages.length || !target) throw new Error(`case ${testCase.id}: messages were not all saved`);

      const results = await extractAllPending(
        () => engine.semanticMemory.processPendingExtractions({ tenantId: scope.tenantId, userId: scope.userId }),
        log,
      );
      // Context user messages are extracted too (they're pending); only the target is scored.
      const { saved, extracted } = collectForMessage(results, target.id);
      const { pairs, verdicts } = await pairMemories(testCase, saved, judge);
      observations.push({ id: testCase.id, split: testCase.split, testCase, saved, extracted, pairs, verdicts });
      log(`  run ${runIndex + 1} case ${index + 1}/${cases.length} ${testCase.id}: ${saved.length} saved`);
    }

    const scores = observations.map(scoreCase);
    return {
      metrics: scoreExtraction(scores),
      cases: observations.map((observation, index) => caseResult(observation, scores[index]!)),
    };
  },

  report(result: EvalResultFile, flags) {
    return formatReport(result, Boolean(flags.verdicts));
  },
};

type ReportedCase = CaseResult & {
  input: { message: string; writtenAt: string };
  expected: ExpectedMemory[] | { skip: string };
  actual: {
    saved: Array<ActualMemory & { matchedExpected: number | null; matchedBy: string | null }>;
    missed: number[];
    extracted: ExtractedCandidate[];
    judgeVerdicts: JudgeVerdictRecord[];
    judgeError: boolean;
  };
};

const describeActual = (memory: ActualMemory) =>
  `[${memory.kind}${memory.category ? `/${memory.category}` : ""}${memory.occurredAt ? ` ${memory.occurredAt}` : ""}`
  + `${memory.durability === null ? "" : ` d=${memory.durability}`}] ${memory.content}`;

function formatReport(result: EvalResultFile, withVerdicts: boolean): string {
  const lines: string[] = [];
  const runs = result.runs;
  const ids = runs[0]?.cases.map((testCase) => testCase.id) ?? [];
  const failing = ids.filter((id) => runs.some((run) => !run.cases.find((c) => c.id === id)?.pass));
  lines.push(`failing cases (${failing.length}/${ids.length}; passes shown as k/${runs.length} runs):`);
  for (const id of failing) {
    const passes = runs.filter((run) => run.cases.find((c) => c.id === id)?.pass).length;
    // Details from the first run where it failed.
    const testCase = runs.map((run) => run.cases.find((c) => c.id === id)).find((c) => c && !c.pass) as ReportedCase;
    lines.push(`  ${id} (${passes}/${runs.length}) ${JSON.stringify(testCase.input.message)}`);
    const expected = Array.isArray(testCase.expected) ? testCase.expected : [];
    for (const index of testCase.actual.missed) lines.push(`    missed: ${expected[index]!.content}`);
    for (const memory of testCase.actual.saved) {
      if (memory.matchedExpected === null) {
        lines.push(`    unexpected: ${describeActual(memory)}`);
        continue;
      }
      const label = expected[memory.matchedExpected]!;
      if (label.kind !== memory.kind) lines.push(`    wrong kind: ${describeActual(memory)} (expected ${label.kind})`);
      else if (label.kind === "event" && !dateMatches(label, memory.occurredAt)) {
        lines.push(`    wrong date: ${describeActual(memory)} (expected ${label.occurredAt ?? label.occurredBetween?.join("..")})`);
      }
    }
    const notSaved = testCase.actual.extracted.filter((candidate) => candidate.outcome !== "saved");
    for (const candidate of notSaved) {
      lines.push(`    extracted, not saved (${candidate.outcome}): [${candidate.kind} d=${candidate.durability}] ${candidate.content}`);
    }
    if (testCase.actual.judgeError) lines.push("    judge error: case left out of metrics");
  }
  if (failing.length === 0) lines.push("  none");

  if (withVerdicts) {
    lines.push("", "judge verdicts (all runs):");
    for (const run of runs) {
      for (const testCase of run.cases as ReportedCase[]) {
        for (const verdict of testCase.actual.judgeVerdicts) {
          lines.push(`  run ${run.runIndex + 1} ${testCase.id}: ${verdict.verdict}`);
          lines.push(`    expected: ${verdict.expected}`);
          lines.push(`    actual:   ${verdict.actual}`);
        }
      }
    }
  }
  return lines.join("\n");
}

export const __test = { extractAllPending };
