import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { RecallExtractionMessage, RecallSemanticFactCandidate } from "@recall/engine";
import type { EvalResultFile } from "../src/harness/results.js";
import { runEval } from "../src/harness/run-eval.js";
import {
  evaluateChecks,
  formatReport,
  scoreUpdates,
  sessionMessages,
  updatesEval,
  validateScenario,
  type MemorySnapshot,
  type ScenarioOutcome,
  type UpdatesScenario,
} from "../src/evals/updates.js";

function scenario(overrides: Partial<UpdatesScenario> = {}): UpdatesScenario {
  return {
    id: "s",
    description: "d",
    sessions: [{ date: "2026-10-01", messages: [{ role: "user", content: "I live in Berlin." }] }],
    checks: [{ type: "facts", status: "active", pattern: "berlin", count: 1 }],
    ...overrides,
  };
}

const snapshot = (overrides: Partial<MemorySnapshot> = {}): MemorySnapshot => ({ facts: [], episodes: [], retrieved: {}, ...overrides });
const fact = (content: string, status = "active") => ({ id: content, content, category: "identity_personal_life", status });

describe("validateScenario", () => {
  it("accepts a well-formed scenario", () => {
    assert.doesNotThrow(() => validateScenario(scenario()));
  });

  it("rejects bad dates, out-of-order sessions, bad patterns and bad count rules", () => {
    assert.throws(() => validateScenario(scenario({ sessions: [{ date: "1/10/2026", messages: [{ role: "user", content: "x" }] }] })), /YYYY-MM-DD/);
    assert.throws(() => validateScenario(scenario({ sessions: [
      { date: "2026-10-02", messages: [{ role: "user", content: "x" }] },
      { date: "2026-10-01", messages: [{ role: "user", content: "y" }] },
    ] })), /date order/);
    assert.throws(() => validateScenario(scenario({ sessions: [{ date: "2026-10-01", messages: [{ role: "assistant", content: "x" }] }] })), /user message/);
    assert.throws(() => validateScenario(scenario({ checks: [{ type: "facts", status: "active", pattern: "(", count: 1 }] })), /bad pattern/);
    assert.throws(() => validateScenario(scenario({ checks: [{ type: "episodes", pattern: "x" } as never] })), /exactly one of count/);
    assert.throws(() => validateScenario(scenario({ checks: [{ type: "episodes", pattern: "x", count: 1, atLeast: 1 } as never] })), /exactly one of count/);
    assert.throws(() => validateScenario(scenario({ checks: [{ type: "facts", pattern: "x", count: 1 } as never] })), /status/);
    assert.throws(() => validateScenario(scenario({ checks: [{ type: "nope", pattern: "x" } as never] })), /unknown check type/);
  });
});

describe("sessionMessages", () => {
  it("sends messages a minute apart from midday UTC", () => {
    const messages = sessionMessages({ date: "2026-10-05", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] });
    assert.deepEqual(messages.map((m) => m.createdAt.toISOString()), ["2026-10-05T12:00:00.000Z", "2026-10-05T12:01:00.000Z"]);
  });
});

describe("evaluateChecks", () => {
  it("counts facts by status, case-insensitively, exactly or at least", () => {
    const memory = snapshot({ facts: [fact("The user lives in Pune."), fact("The user lives in Berlin.", "superseded")] });
    const outcomes = evaluateChecks([
      { type: "facts", status: "active", pattern: "pune", count: 1 },
      { type: "facts", status: "active", pattern: "berlin", count: 0 },
      { type: "facts", status: "superseded", pattern: "berlin", atLeast: 1 },
      { type: "facts", status: "active", pattern: "pune", count: 2 },
    ], memory);
    assert.deepEqual(outcomes.map((o) => o.pass), [true, true, true, false]);
    assert.deepEqual(outcomes[0]!.found, ["The user lives in Pune."]);
  });

  it("supports negative lookahead to ignore facts about other people", () => {
    const memory = snapshot({ facts: [fact("The user lives in Berlin."), fact("The user's friend Arjun moved to Pune.")] });
    const [outcome] = evaluateChecks([{ type: "facts", status: "active", pattern: "^(?!.*\\b(friend|arjun)\\b).*\\bpune\\b", count: 0 }], memory);
    assert.equal(outcome!.pass, true);
  });

  it("counts episodes and checks the top retrieved fact", () => {
    const memory = snapshot({
      episodes: [{ id: "1", content: "Ran a half marathon", occurredAt: "2026-11-01" }, { id: "2", content: "Ran a half-marathon on Sunday", occurredAt: "2026-11-01" }],
      retrieved: { "Where do I live?": [{ content: "The user lives in Pune.", score: 0.8 }, { content: "Berlin", score: 0.5 }] },
    });
    const outcomes = evaluateChecks([
      { type: "episodes", pattern: "half[- ]marathon", count: 1 },
      { type: "topFact", query: "Where do I live?", pattern: "pune" },
      { type: "topFact", query: "Where do I live?", pattern: "berlin" },
      { type: "topFact", query: "never asked", pattern: "x" },
    ], memory);
    assert.deepEqual(outcomes.map((o) => o.pass), [false, true, false, false]);
    assert.equal(outcomes[0]!.found.length, 2);
  });
});

describe("scoreUpdates", () => {
  const outcome = (pass: boolean, knownFailure?: string, checks = [pass]): ScenarioOutcome => ({
    scenario: { ...scenario(), split: "dev", ...(knownFailure ? { knownFailure } : {}) },
    checks: checks.map((p) => ({ check: { type: "facts", status: "active", pattern: "x", count: 1 }, pass: p, found: [] })),
    pass,
  });

  it("separates new failures from known ones", () => {
    const metrics = scoreUpdates([outcome(true), outcome(false, undefined, [true, false]), outcome(false, "#24"), outcome(true, "#24")]);
    assert.equal(metrics.scenarioPassRate, 0.5);
    assert.equal(metrics.passRateExcludingKnown, 0.5);
    assert.equal(metrics.newFailures, 1);
    assert.equal(metrics.knownFailuresPassing, 1);
    assert.equal(metrics.checkPassRate, 3 / 5);
  });

  it("does not let a known failure hide a new one", () => {
    const metrics = scoreUpdates([outcome(false), outcome(false, "#24")]);
    assert.equal(metrics.newFailures, 1);
    assert.equal(metrics.passRateExcludingKnown, 0);
  });
});

describe("formatReport", () => {
  const check = { type: "facts" as const, status: "active" as const, pattern: "pune", count: 1 };
  const run = (runIndex: number, passes: Record<string, boolean>, known: Record<string, string> = {}) => ({
    runIndex, runId: `r${runIndex}`, tenant: "eval-x", metrics: {},
    cases: Object.entries(passes).map(([id, pass]) => ({
      id, split: "dev" as const, pass,
      input: { knownFailure: known[id] ?? null },
      expected: [check],
      actual: { checks: [{ pass, found: pass ? ["Pune"] : [] }] },
    })),
  });

  it("lists new, known, flaky and fixed scenarios", () => {
    const known = { k: "#24", fixed: "#24" };
    const result = { runs: [
      run(0, { ok: true, bad: false, flaky: true, k: false, fixed: true }, known),
      run(1, { ok: true, bad: false, flaky: false, k: false, fixed: true }, known),
    ] } as unknown as EvalResultFile;
    const report = formatReport(result);
    assert.match(report, /new failures \(2\):/);
    assert.match(report, /bad \(0\/2 runs passed\)/);
    assert.match(report, /flaky \(1\/2 runs passed flaky\)/);
    assert.match(report, /known failures \(1\):\n {2}k \(0\/2 runs passed\) known: #24/);
    assert.match(report, /fixed passed 2\/2 runs: remove its knownFailure/);
    assert.match(report, /failed: exactly 1 active facts match \/pune\/; found nothing/);
    assert.doesNotMatch(report, /\bok\b/);
  });
});

describe("updates eval", () => {
  it("replays sessions in order, supersedes on update, and checks memory through the public API", async () => {
    const root = await mkdtemp(join(tmpdir(), "updates-eval-"));
    try {
      const scenarios: UpdatesScenario[] = [
        scenario({
          id: "move",
          sessions: [
            { date: "2026-08-03", messages: [{ role: "user", content: "I live in Berlin." }] },
            { date: "2026-09-02", messages: [{ role: "user", content: "I moved to Pune." }] },
          ],
          checks: [
            { type: "facts", status: "active", pattern: "berlin", count: 0 },
            { type: "facts", status: "active", pattern: "pune", count: 1 },
            { type: "facts", status: "superseded", pattern: "berlin", count: 1 },
            { type: "topFact", query: "Where do I live?", pattern: "pune" },
          ],
        }),
        scenario({
          id: "repeat",
          sessions: [
            { date: "2026-09-01", messages: [{ role: "user", content: "I'm vegetarian." }] },
            { date: "2026-09-11", messages: [{ role: "user", content: "I'm vegetarian." }] },
          ],
          checks: [{ type: "facts", status: "active", pattern: "vegetarian", count: 1 }],
        }),
        scenario({
          id: "event-twice",
          knownFailure: "#24",
          sessions: [
            { date: "2026-11-02", messages: [{ role: "user", content: "I ran a half marathon yesterday." }] },
            { date: "2026-11-04", messages: [{ role: "user", content: "Sore from Sunday's half marathon." }] },
          ],
          checks: [{ type: "episodes", pattern: "half marathon", count: 1 }],
        }),
      ];
      await mkdir(join(root, "datasets", "updates", "v1", "dev"), { recursive: true });
      await writeFile(join(root, "datasets", "updates", "v1", "dev", "scenarios.json"), JSON.stringify(scenarios));
      // A newer version (like the final v2 benchmark) is ignored: the eval is pinned to v1.
      await mkdir(join(root, "datasets", "updates", "v2", "dev"), { recursive: true });
      await writeFile(join(root, "datasets", "updates", "v2", "dev", "scenarios.json"), JSON.stringify([{ id: "v2-only" }]));

      const factFor = (content: string) => {
        if (content.includes("Berlin")) return "The user lives in Berlin.";
        if (content.includes("Pune")) return "The user lives in Pune.";
        if (content.includes("vegetarian")) return "The user is vegetarian.";
        return null;
      };
      const extractor = {
        async extract({ messages, targets }: { messages: RecallExtractionMessage[]; targets: Array<{ id: string; writtenAt: Date }> }) {
          return targets.flatMap(({ id, writtenAt }): RecallSemanticFactCandidate[] => {
            const content = messages.find((m) => m.id === id)!.content;
            const text = factFor(content);
            if (text) return [{ content: text, category: "identity_personal_life", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: id }];
            const day = new Date(writtenAt);
            day.setUTCHours(0, 0, 0, 0);
            // A different wording per message, so the engine can't skip it as an exact repeat.
            return [{ content: `The user ran a half marathon (${content})`, category: "identity_personal_life", kind: "event", durability: 0.8, occurredAt: day, sourceMessageId: id }];
          });
        },
      };
      // Same text: same; a new city over an old one: update; else new.
      const comparator = {
        async compare(candidate: { content: string }, existing: Array<{ id: string; content: string }>) {
          const same = existing.find((e) => e.content === candidate.content);
          if (same) return { action: "same" as const, existingMemoryId: same.id };
          const city = existing.find((e) => e.content.startsWith("The user lives in") && candidate.content.startsWith("The user lives in"));
          if (city) return { action: "update" as const, existingMemoryId: city.id };
          return { action: "new" as const, existingMemoryId: null };
        },
      };
      // Never matches episodes, so event-twice stays a failing known failure.
      const episodeComparator = { async compare() { return { action: "different" as const, existingEpisodeId: null }; } };
      const definition = {
        ...updatesEval,
        engineOptions: { semanticFactExtractor: extractor, semanticFactComparator: comparator, episodeComparator },
      };

      const { result } = await runEval(definition, { runs: 1, split: "dev", datasetsDir: join(root, "datasets"), resultsDir: join(root, "results") });
      assert.equal(result.dataset.version, "v1");
      const run = result.runs[0]!;
      assert.deepEqual(run.cases.map((c) => [c.id, c.pass]), [["move", true], ["repeat", true], ["event-twice", false]]);
      assert.equal(run.metrics.newFailures, 0);
      assert.equal(run.metrics.passRateExcludingKnown, 1);
      assert.equal(run.metrics.scenarioPassRate, 2 / 3);
      const report = updatesEval.report!(result, {});
      assert.match(report, /new failures \(0\):\n {2}none/);
      assert.match(report, /known failures \(1\):\n {2}event-twice \(0\/1 runs passed\) known: #24/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
