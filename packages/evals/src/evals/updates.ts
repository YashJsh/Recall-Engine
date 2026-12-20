import type { RecallAutomaticSemanticMemoryResult, RecallEngine, RecallSemanticMemoryScope } from "@recall/engine";
import type { Split } from "../harness/datasets.js";
import { extractAllPending } from "../harness/pending-extraction.js";
import type { CaseResult, EvalResultFile } from "../harness/results.js";
import type { EvalDefinition } from "../harness/run-eval.js";

/**
 * Updates & duplicates eval: replays scripted scenarios (dated sessions days apart) through the real
 * pipeline, one user per scenario, then checks through the public API that memory stayed correct:
 * one active version of a changed fact, the old one superseded, repeated facts and events saved once,
 * and unrelated statements (a friend's move) leaving the user's facts alone.
 *
 * Checks match memory text with case-insensitive regexes, so they are code, not a judge.
 */

export interface ScenarioMessage {
  role: "user" | "assistant";
  content: string;
}

/** One conversation. Its messages are sent a minute apart from midday UTC on `date`. */
export interface ScenarioSession {
  /** YYYY-MM-DD. */
  date: string;
  messages: ScenarioMessage[];
}

/** How many memories must match: exactly `count`, or at least `atLeast`. */
type CountRule = { count: number; atLeast?: never } | { atLeast: number; count?: never };

export type ScenarioCheck =
  /** Facts the scenario saved, by their current status, whose text matches `pattern`. */
  | ({ type: "facts"; status: "active" | "superseded"; pattern: string } & CountRule)
  /** The user's episodes whose text matches `pattern`. */
  | ({ type: "episodes"; pattern: string } & CountRule)
  /** The best semantic-memory hit for `query` matches `pattern`. */
  | { type: "topFact"; query: string; pattern: string };

export interface UpdatesScenario {
  id: string;
  /** What the scenario tests, in a sentence. */
  description: string;
  sessions: ScenarioSession[];
  checks: ScenarioCheck[];
  /**
   * Set when the scenario is expected to fail for a known, tracked reason (e.g. "#24 ..."). Its
   * failures are reported apart from new ones, and a pass is flagged so the label can be removed.
   */
  knownFailure?: string;
}

export interface MemorySnapshot {
  facts: Array<{ id: string; content: string; category: string; status: string }>;
  episodes: Array<{ id: string; content: string; occurredAt: string | null }>;
  /** Top hits per topFact query, best first. */
  retrieved: Record<string, Array<{ content: string; score: number }>>;
}

export interface CheckOutcome {
  check: ScenarioCheck;
  pass: boolean;
  /** What was found, e.g. the matching memories or the top hit. */
  found: string[];
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TOP_FACT_LIMIT = 5;
const EPISODE_LIST_LIMIT = 100;

function compile(pattern: string, where: string): RegExp {
  try {
    return new RegExp(pattern, "i");
  } catch (error) {
    throw new Error(`${where}: bad pattern ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Throws on a malformed scenario, before anything is sent to the engine. */
export function validateScenario(scenario: UpdatesScenario): void {
  const where = `scenario ${scenario.id}`;
  if (!Array.isArray(scenario.sessions) || scenario.sessions.length === 0) throw new Error(`${where}: needs at least one session`);
  let previous = "";
  for (const session of scenario.sessions) {
    if (!DATE_PATTERN.test(session.date)) throw new Error(`${where}: session date must be YYYY-MM-DD`);
    if (session.date < previous) throw new Error(`${where}: sessions must be in date order`);
    previous = session.date;
    if (!session.messages.some((message) => message.role === "user")) throw new Error(`${where}: every session needs a user message`);
  }
  if (!Array.isArray(scenario.checks) || scenario.checks.length === 0) throw new Error(`${where}: needs at least one check`);
  for (const check of scenario.checks) {
    compile(check.pattern, where);
    if (check.type === "topFact") {
      if (!check.query) throw new Error(`${where}: topFact check needs a query`);
      continue;
    }
    if (check.type !== "facts" && check.type !== "episodes") throw new Error(`${where}: unknown check type ${JSON.stringify((check as { type: unknown }).type)}`);
    if (check.type === "facts" && check.status !== "active" && check.status !== "superseded") throw new Error(`${where}: facts check needs status active or superseded`);
    const hasCount = Number.isInteger(check.count) && check.count! >= 0;
    const hasAtLeast = Number.isInteger(check.atLeast) && check.atLeast! >= 1;
    if (hasCount === hasAtLeast) throw new Error(`${where}: ${check.type} check needs exactly one of count (>= 0) or atLeast (>= 1)`);
  }
}

/** The session's messages, a minute apart from midday UTC on its date. */
export function sessionMessages(session: ScenarioSession): Array<ScenarioMessage & { createdAt: Date }> {
  const start = new Date(`${session.date}T12:00:00.000Z`).getTime();
  return session.messages.map((message, index) => ({ ...message, createdAt: new Date(start + index * 60_000) }));
}

const countPasses = (rule: CountRule, matches: number) => (rule.count !== undefined ? matches === rule.count : matches >= rule.atLeast!);

/** Runs every check against a snapshot of the user's memory. Pure. */
export function evaluateChecks(checks: readonly ScenarioCheck[], snapshot: MemorySnapshot): CheckOutcome[] {
  return checks.map((check) => {
    const pattern = compile(check.pattern, "check");
    if (check.type === "topFact") {
      const top = snapshot.retrieved[check.query]?.[0];
      return { check, pass: top !== undefined && pattern.test(top.content), found: top ? [top.content] : [] };
    }
    const pool = check.type === "facts"
      ? snapshot.facts.filter((fact) => fact.status === check.status).map((fact) => fact.content)
      : snapshot.episodes.map((episode) => episode.content);
    const found = pool.filter((content) => pattern.test(content));
    return { check, pass: countPasses(check, found.length), found };
  });
}

export interface ScenarioOutcome {
  scenario: UpdatesScenario & { split: Split };
  checks: CheckOutcome[];
  pass: boolean;
}

/**
 * Per run: share of scenarios where every check passed, the same over scenarios without a known
 * failure, how many of those failed (new failures), how many known failures passed, and the share
 * of individual checks that passed.
 */
export function scoreUpdates(outcomes: readonly ScenarioOutcome[]): Record<string, number | null> {
  const share = (passes: boolean[]) => (passes.length === 0 ? null : passes.filter(Boolean).length / passes.length);
  const expectedToPass = outcomes.filter((outcome) => !outcome.scenario.knownFailure);
  const known = outcomes.filter((outcome) => outcome.scenario.knownFailure);
  return {
    scenarioPassRate: share(outcomes.map((outcome) => outcome.pass)),
    passRateExcludingKnown: share(expectedToPass.map((outcome) => outcome.pass)),
    newFailures: expectedToPass.filter((outcome) => !outcome.pass).length,
    knownFailuresPassing: known.filter((outcome) => outcome.pass).length,
    checkPassRate: share(outcomes.flatMap((outcome) => outcome.checks.map((check) => check.pass))),
  };
}

/** The scenario's saved facts (with their current status), the user's episodes, and top hits per query. */
async function snapshotMemory(
  engine: RecallEngine,
  scope: RecallSemanticMemoryScope,
  results: readonly RecallAutomaticSemanticMemoryResult[],
  checks: readonly ScenarioCheck[],
): Promise<MemorySnapshot> {
  const factIds = [...new Set(results.flatMap((result) => result.saved.map((fact) => fact.id)))];
  const facts: MemorySnapshot["facts"] = [];
  for (const id of factIds) {
    const fact = await engine.semanticMemory.getById(scope, id);
    if (fact) facts.push({ id: fact.id, content: fact.content, category: fact.category, status: fact.status });
  }
  const episodes = (await engine.episodicMemory.list(scope, { limit: EPISODE_LIST_LIMIT })).map((episode) => ({
    id: episode.id, content: episode.content, occurredAt: episode.occurredAt ? episode.occurredAt.toISOString().slice(0, 10) : null,
  }));
  const retrieved: MemorySnapshot["retrieved"] = {};
  for (const check of checks) {
    if (check.type !== "topFact" || retrieved[check.query]) continue;
    const hits = await engine.semanticMemory.retrieve(scope, check.query, { limit: TOP_FACT_LIMIT, scoreThreshold: 0 });
    retrieved[check.query] = hits.map((hit) => ({ content: hit.content, score: hit.score }));
  }
  return { facts, episodes, retrieved };
}

export const updatesEval: EvalDefinition<UpdatesScenario> = {
  name: "updates",
  dataset: "updates",
  // v2 is the final benchmark, run only with --dataset-version v2 once open issues are fixed.
  datasetVersion: "v1",
  defaultRuns: 3,

  async run({ engine, tenant, cases, runIndex, log }) {
    for (const scenario of cases) validateScenario(scenario);
    const outcomes: ScenarioOutcome[] = [];
    const caseResults: CaseResult[] = [];
    for (const [index, scenario] of cases.entries()) {
      // A user per scenario: one scenario's facts can't dedupe or supersede another's.
      const scope = await engine.identities.ensureScope({
        tenant, userExternalId: `eval-user-${scenario.id}`, sessionExternalId: `eval-session-${scenario.id}`,
      });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const results: RecallAutomaticSemanticMemoryResult[] = [];
      for (const [sessionIndex, session] of scenario.sessions.entries()) {
        const conversation = await engine.conversations.create(scope, `updates eval: ${scenario.id} #${sessionIndex + 1}`);
        const messages = sessionMessages(session);
        const { appended } = await engine.conversations.appendMessages(scope, conversation.id, messages);
        if (appended.length !== messages.length) throw new Error(`scenario ${scenario.id}: session ${sessionIndex + 1} messages were not all saved`);
        // Extract each session before the next, so later facts are compared with earlier ones.
        results.push(...await extractAllPending(() => engine.semanticMemory.processPendingExtractions(userScope), log));
      }

      const snapshot = await snapshotMemory(engine, userScope, results, scenario.checks);
      const checks = evaluateChecks(scenario.checks, snapshot);
      const pass = checks.every((check) => check.pass);
      outcomes.push({ scenario, checks, pass });
      caseResults.push({
        id: scenario.id,
        split: scenario.split,
        input: { description: scenario.description, sessions: scenario.sessions, knownFailure: scenario.knownFailure ?? null },
        expected: scenario.checks,
        actual: {
          checks: checks.map(({ pass: checkPass, found }) => ({ pass: checkPass, found })),
          memory: snapshot,
          supersededMemoryIds: results.flatMap((result) => result.supersededMemoryIds),
          skipped: results.flatMap((result) => result.skipped.map(({ candidate, reason }) => ({ kind: candidate.kind, content: candidate.content, reason }))),
        },
        pass,
      });
      log(`  run ${runIndex + 1} scenario ${index + 1}/${cases.length} ${scenario.id}: ${pass ? "pass" : "FAIL"}`);
    }
    return { metrics: scoreUpdates(outcomes), cases: caseResults };
  },

  report(result: EvalResultFile) {
    return formatReport(result);
  },
};

type ReportedCase = CaseResult & {
  input: { knownFailure: string | null };
  expected: ScenarioCheck[];
  actual: { checks: Array<{ pass: boolean; found: string[] }> };
};

export function describeCheck(check: ScenarioCheck): string {
  if (check.type === "topFact") return `top fact for ${JSON.stringify(check.query)} matches /${check.pattern}/`;
  const what = check.type === "facts" ? `${check.status} facts` : "episodes";
  const rule = check.count !== undefined ? `exactly ${check.count}` : `at least ${check.atLeast}`;
  return `${rule} ${what} match /${check.pattern}/`;
}

/** Scenarios failing in any run, split into new failures and known ones; flaky ones marked; fixed known failures flagged. */
export function formatReport(result: EvalResultFile): string {
  const runs = result.runs;
  const ids = runs[0]?.cases.map((c) => c.id) ?? [];
  const casesOf = (id: string) => runs.map((run) => run.cases.find((c) => c.id === id) as ReportedCase | undefined);
  const lines: string[] = [];
  const newLines: string[] = [];
  const knownLines: string[] = [];
  const fixedLines: string[] = [];

  for (const id of ids) {
    const perRun = casesOf(id);
    const passes = perRun.filter((c) => c?.pass).length;
    const known = perRun[0]?.input.knownFailure ?? null;
    if (passes === runs.length) {
      if (known) fixedLines.push(`  ${id} passed ${passes}/${runs.length} runs: remove its knownFailure (${known})`);
      continue;
    }
    const flaky = passes > 0 ? " flaky" : "";
    const target = known ? knownLines : newLines;
    target.push(`  ${id} (${passes}/${runs.length} runs passed${flaky})${known ? ` known: ${known}` : ""}`);
    // Details from the first failing run.
    const failing = perRun.find((c) => c && !c.pass)!;
    failing.expected.forEach((check, index) => {
      const outcome = failing.actual.checks[index];
      if (!outcome || outcome.pass) return;
      target.push(`    failed: ${describeCheck(check)}; found ${outcome.found.length ? outcome.found.map((f) => JSON.stringify(f)).join(", ") : "nothing"}`);
    });
  }

  lines.push(`new failures (${newLines.filter((line) => !line.startsWith("    ")).length}):`, ...(newLines.length ? newLines : ["  none"]));
  lines.push(`known failures (${knownLines.filter((line) => !line.startsWith("    ")).length}):`, ...(knownLines.length ? knownLines : ["  none"]));
  if (fixedLines.length) lines.push("known failures now passing:", ...fixedLines);
  return lines.join("\n");
}
