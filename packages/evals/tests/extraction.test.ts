import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { RecallAutomaticSemanticMemoryResult, RecallExtractionMessage, RecallSemanticFactCandidate } from "@recall/engine";
import {
  __test,
  caseMessages,
  collectForMessage,
  dateMatches,
  extractionEval,
  normalizeText,
  pairMemories,
  scoreCase,
  scoreExtraction,
  type ActualMemory,
  type CaseObservation,
  type ExtractionCase,
} from "../src/evals/extraction.js";
import { runEval } from "../src/harness/run-eval.js";
import { JudgeError, type Judge } from "../src/judges/judge.js";

/** Says CORRECT when the pair is listed, WRONG otherwise; "!" in the actual text throws a judge error. */
function fakeJudge(same: Array<[string, string]>): Judge & { calls: number } {
  const judge = {
    baseUrl: "fake", model: "fake", calls: 0,
    async judge(_question: string, expected: string, actual: string) {
      judge.calls += 1;
      if (actual.includes("!")) throw new JudgeError("bad reply");
      const verdict = same.some(([e, a]) => e === expected && a === actual) ? "CORRECT" as const : "WRONG" as const;
      return { verdict, raw: verdict, cached: false };
    },
  };
  return judge;
}

const fact = (content: string, category = "identity_personal_life"): ActualMemory => ({ kind: "fact", content, category, occurredAt: null, durability: 0.9 });
const event = (content: string, occurredAt: string | null): ActualMemory => ({ kind: "event", content, category: null, occurredAt, durability: 0.8 });

function testCase(overrides: Partial<ExtractionCase>): ExtractionCase {
  return { id: "c", writtenAt: "2026-11-26", message: "m", expected: [], ...overrides };
}

function observe(c: ExtractionCase, saved: ActualMemory[], pairs: CaseObservation["pairs"], verdicts: CaseObservation["verdicts"] = []): CaseObservation {
  return { id: c.id, split: "dev", testCase: c, saved, extracted: [], pairs, verdicts };
}

describe("normalizeText and dateMatches", () => {
  it("ignores case, punctuation and spacing", () => {
    assert.equal(normalizeText("The user is  pescatarian."), normalizeText("the user is pescatarian"));
    assert.notEqual(normalizeText("The user is vegan."), normalizeText("The user is vegetarian."));
  });

  it("checks exact dates and inclusive ranges", () => {
    assert.equal(dateMatches({ kind: "event", content: "", occurredAt: "2026-11-25" }, "2026-11-25"), true);
    assert.equal(dateMatches({ kind: "event", content: "", occurredAt: "2026-11-25" }, "2026-11-24"), false);
    const range = { kind: "event" as const, content: "", occurredBetween: ["2026-11-01", "2026-11-30"] as [string, string] };
    assert.equal(dateMatches(range, "2026-11-01"), true);
    assert.equal(dateMatches(range, "2026-11-30"), true);
    assert.equal(dateMatches(range, "2026-12-01"), false);
    assert.equal(dateMatches(range, null), false);
  });
});

describe("pairMemories", () => {
  it("pairs exact text without the judge, then asks the judge for the rest", async () => {
    const c = testCase({ expected: [
      { kind: "fact", content: "The user lives in Oslo." },
      { kind: "event", content: "The user got a puppy on 2026-11-26.", occurredAt: "2026-11-26" },
    ] });
    const saved = [event("User adopted a puppy named Fjord on 2026-11-26.", "2026-11-26"), fact("the user lives in oslo")];
    const judge = fakeJudge([["The user got a puppy on 2026-11-26.", "User adopted a puppy named Fjord on 2026-11-26."]]);
    const { pairs, verdicts } = await pairMemories(c, saved, judge);
    assert.deepEqual(pairs, [{ expected: 0, actual: 1, by: "exact" }, { expected: 1, actual: 0, by: "judge" }]);
    assert.equal(judge.calls, 1);
    assert.equal(verdicts[0]!.verdict, "CORRECT");
  });

  it("pairs one-to-one, required labels before optional ones", async () => {
    const c = testCase({ expected: [
      { kind: "fact", content: "optional", optional: true },
      { kind: "fact", content: "required" },
    ] });
    // The judge would accept the one saved memory for either label; the required label gets it.
    const judge = fakeJudge([["optional", "x"], ["required", "x"]]);
    const { pairs } = await pairMemories(c, [fact("x")], judge);
    assert.deepEqual(pairs, [{ expected: 1, actual: 0, by: "judge" }]);
  });

  it("records judge errors instead of counting them as WRONG", async () => {
    const c = testCase({ expected: [{ kind: "fact", content: "a" }] });
    const { pairs, verdicts } = await pairMemories(c, [fact("b!")], fakeJudge([]));
    assert.deepEqual(pairs, []);
    assert.equal(verdicts[0]!.verdict, "ERROR");
  });
});

describe("scoreCase and scoreExtraction", () => {
  it("passes a case with every required label saved, right kind and date, and nothing extra", () => {
    const c = testCase({ expected: [
      { kind: "event", content: "e", occurredAt: "2026-11-25" },
      { kind: "fact", content: "o", optional: true },
    ] });
    const score = scoreCase(observe(c, [event("e", "2026-11-25")], [{ expected: 0, actual: 0, by: "exact" }]));
    assert.equal(score.pass, true);
    assert.equal(score.required, 1);
    assert.deepEqual(score.dateChecks, [true]);
  });

  it("fails on a wrong date, a wrong kind, a miss, or an unexpected save", () => {
    const c = testCase({ expected: [{ kind: "event", content: "e", occurredAt: "2026-11-25" }] });
    assert.equal(scoreCase(observe(c, [event("e", "2026-11-24")], [{ expected: 0, actual: 0, by: "exact" }])).pass, false);
    assert.equal(scoreCase(observe(c, [fact("e")], [{ expected: 0, actual: 0, by: "exact" }])).pass, false);
    assert.equal(scoreCase(observe(c, [], [])).pass, false);
    assert.equal(scoreCase(observe(c, [event("e", "2026-11-25"), fact("junk")], [{ expected: 0, actual: 0, by: "exact" }])).pass, false);
  });

  it("does not fail a case on category alone", () => {
    const c = testCase({ expected: [{ kind: "fact", content: "f", category: "preferences_beliefs" }] });
    const score = scoreCase(observe(c, [fact("f")], [{ expected: 0, actual: 0, by: "exact" }]));
    assert.equal(score.pass, true);
    assert.deepEqual(score.categoryChecks, [false]);
  });

  it("does not score category against the old three labels", () => {
    const c = testCase({ expected: [{ kind: "fact", content: "f", category: "preference" }] });
    assert.deepEqual(scoreCase(observe(c, [fact("f")], [{ expected: 0, actual: 0, by: "exact" }])).categoryChecks, []);
  });

  it("micro-averages counts and scores skip cases", () => {
    const labeled = testCase({ expected: [{ kind: "fact", content: "a" }, { kind: "fact", content: "b" }] });
    const skip = testCase({ id: "s", skip: "question" });
    const metrics = scoreExtraction([
      scoreCase(observe(labeled, [fact("a")], [{ expected: 0, actual: 0, by: "exact" }])), // 1 of 2 required
      scoreCase(observe(skip, [fact("junk")], [])), // junk save in a skip case
      scoreCase(observe(skip, [], [])),
    ]);
    assert.equal(metrics.precision, 0.5);
    assert.equal(metrics.recall, 0.5);
    assert.equal(metrics.f1, 0.5);
    assert.equal(metrics.skipAccuracy, 0.5);
    assert.equal(metrics.kindAccuracy, 1);
    assert.equal(metrics.dateAccuracy, null);
    assert.equal(metrics.casePassRate, 1 / 3);
    assert.equal(metrics.judgeErrors, 0);
  });

  it("leaves cases with judge errors out of the metrics", () => {
    const c = testCase({ expected: [{ kind: "fact", content: "a" }] });
    const metrics = scoreExtraction([scoreCase(observe(c, [fact("b")], [], [{ expected: "a", actual: "b", verdict: "ERROR", detail: "" }]))]);
    assert.equal(metrics.judgeErrors, 1);
    assert.equal(metrics.recall, null);
  });
});

describe("collectForMessage", () => {
  const candidate = (content: string, kind: "fact" | "event" | "request", sourceMessageId: string, durability = 0.9): RecallSemanticFactCandidate =>
    ({ content, category: "identity_personal_life", kind, durability, occurredAt: kind === "event" ? new Date("2026-11-25T00:00:00Z") : null, sourceMessageId });

  it("keeps only the target message's memories, with durability and skip reasons", () => {
    const fromTarget = candidate("The user lives in Oslo.", "fact", "t");
    const fromEvent = candidate("The user was promoted on 2026-11-25.", "event", "t", 0.85);
    const fromRequest = candidate("Suggest a schedule.", "request", "t", 0.05);
    const fromContext = candidate("The user has a dog named Max.", "fact", "ctx");
    const base = { id: "", category: "identity_personal_life" as const, status: "active" as const, sourceConversationId: "c", supersedesMemoryId: null, statedAt: new Date(), validUntil: null, createdAt: new Date(), updatedAt: new Date() };
    const result: RecallAutomaticSemanticMemoryResult = {
      extracted: [fromTarget, fromEvent, fromRequest, fromContext],
      saved: [
        { ...base, content: fromTarget.content, sourceMessageId: "t" },
        { ...base, content: fromContext.content, sourceMessageId: "ctx" },
      ],
      savedEpisodes: [{ id: "e", content: fromEvent.content, occurredAt: fromEvent.occurredAt, sourceConversationId: "c", sourceMessageId: "t", statedAt: new Date(), createdAt: new Date() }],
      skipped: [{ candidate: { ...fromRequest }, reason: "not_a_fact" }],
      supersededMemoryIds: [],
    };
    const { saved, extracted } = collectForMessage([result], "t");
    assert.deepEqual(saved, [
      { kind: "fact", content: "The user lives in Oslo.", category: "identity_personal_life", occurredAt: null, durability: 0.9 },
      { kind: "event", content: "The user was promoted on 2026-11-25.", category: null, occurredAt: "2026-11-25", durability: 0.85 },
    ]);
    assert.deepEqual(extracted.map((c) => c.outcome), ["saved", "saved", "not_a_fact"]);
  });
});

describe("caseMessages", () => {
  it("sends the target at midday UTC on its date, with context a minute apart before it", () => {
    const messages = caseMessages(testCase({ writtenAt: "2026-11-26", context: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }));
    assert.deepEqual(messages.map((m) => [m.role, m.createdAt.toISOString()]), [
      ["user", "2026-11-26T11:58:00.000Z"],
      ["assistant", "2026-11-26T11:59:00.000Z"],
      ["user", "2026-11-26T12:00:00.000Z"],
    ]);
  });

  it("rejects a bad date", () => {
    assert.throws(() => caseMessages(testCase({ writtenAt: "26/11/2026" })), /YYYY-MM-DD/);
  });
});

describe("extractAllPending", () => {
  const ok = (id: string) => ({ processed: [{ messageIds: [id], conversationId: "c", result: { extracted: [], saved: [], savedEpisodes: [], skipped: [], supersededMemoryIds: [] } }], failed: [] });

  it("reruns failed batches after a wait and keeps every result", async () => {
    const outcomes = [
      { processed: [], failed: [{ messageIds: ["a"], conversationId: "c", error: "429 rate limited" }] },
      ok("a"),
    ];
    const waits: number[] = [];
    const results = await __test.extractAllPending(async () => outcomes.shift()!, () => undefined, async (ms) => { waits.push(ms); });
    assert.equal(results.length, 1);
    assert.equal(waits.length, 1);
  });

  it("stops at once on a daily quota error", async () => {
    const quota = { processed: [], failed: [{ messageIds: ["a"], conversationId: "c", error: "429 Rate limit reached on requests per day (RPD): Limit 100" }] };
    const waits: number[] = [];
    await assert.rejects(__test.extractAllPending(async () => quota, () => undefined, async (ms) => { waits.push(ms); }), /daily request limit/);
    assert.equal(waits.length, 0);
  });

  it("gives up after repeated failures", async () => {
    const failing = { processed: [], failed: [{ messageIds: ["a"], conversationId: "c", error: "boom" }] };
    await assert.rejects(__test.extractAllPending(async () => failing, () => undefined, async () => undefined), /kept failing/);
  });
});

describe("extraction eval", () => {
  it("replays cases through the real pipeline with historical dates and scores the target only", async () => {
    const root = await mkdtemp(join(tmpdir(), "extraction-eval-"));
    try {
      const cases: ExtractionCase[] = [
        { id: "promoted", writtenAt: "2026-11-26", message: "I got promoted yesterday.", expected: [
          { kind: "event", content: "The user was promoted on 2026-11-25.", occurredAt: "2026-11-25" },
        ] },
        { id: "ctx-dog", writtenAt: "2026-12-14", context: [
          { role: "user", content: "My dog is called Max." },
          { role: "assistant", content: "Nice!" },
        ], message: "Actually his name is Bruno.", expected: [{ kind: "fact", category: "identity_personal_life", content: "The user's dog is named Bruno." }] },
        { id: "skip-question", writtenAt: "2026-10-03", message: "How do closures work?", expected: [], skip: "question" },
      ];
      await mkdir(join(root, "datasets", "extraction", "v1", "dev"), { recursive: true });
      await writeFile(join(root, "datasets", "extraction", "v1", "dev", "cases.json"), JSON.stringify(cases));

      // Fake extractor: "yesterday" resolves against the target's writtenAt, proving the date is replayed.
      const seenDates: string[] = [];
      const extractor = {
        async extract({ messages, targets }: { messages: RecallExtractionMessage[]; targets: Array<{ id: string; writtenAt: Date }> }) {
          return targets.flatMap(({ id, writtenAt }): RecallSemanticFactCandidate[] => {
            const content = messages.find((m) => m.id === id)!.content;
            seenDates.push(writtenAt.toISOString());
            const day = new Date(writtenAt.getTime() - 86_400_000);
            day.setUTCHours(0, 0, 0, 0);
            if (content.includes("promoted")) return [{ content: `The user was promoted on ${day.toISOString().slice(0, 10)}.`, category: "identity_personal_life", kind: "event", durability: 0.85, occurredAt: day, sourceMessageId: id }];
            if (content.includes("Max")) return [{ content: "The user has a dog named Max.", category: "identity_personal_life", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: id }];
            if (content.includes("Bruno")) return [{ content: "The user's dog is named Bruno.", category: "identity_personal_life", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: id }];
            return [{ content: "Explain closures.", category: "identity_personal_life", kind: "request", durability: 0.05, occurredAt: null, sourceMessageId: id }];
          });
        },
      };
      const comparator = { async compare() { return { action: "new" as const, existingMemoryId: null }; } };
      const definition = { ...extractionEval, engineOptions: { semanticFactExtractor: extractor, semanticFactComparator: comparator } };

      const { result } = await runEval(definition, {
        runs: 1, split: "dev", datasetsDir: join(root, "datasets"), resultsDir: join(root, "results"), judge: fakeJudge([]),
      });
      const run = result.runs[0]!;
      assert.deepEqual(run.cases.map((c) => [c.id, c.pass]), [["promoted", true], ["ctx-dog", true], ["skip-question", true]]);
      assert.ok(seenDates.includes("2026-11-26T12:00:00.000Z"));
      assert.equal(run.metrics.recall, 1);
      assert.equal(run.metrics.precision, 1);
      assert.equal(run.metrics.dateAccuracy, 1);
      assert.equal(run.metrics.skipAccuracy, 1);
      // The context message's fact (Max) was saved but isn't scored against the Bruno case.
      const dogCase = run.cases[1]!.actual as { saved: unknown[] };
      assert.equal(dogCase.saved.length, 1);
      assert.match(extractionEval.report!(result, {}), /failing cases \(0\/3/);

      // A subset, several at once: dataset order is kept, and the results stay apart from full runs.
      const options = { runs: 1, split: "dev" as const, datasetsDir: join(root, "datasets"), resultsDir: join(root, "results"), judge: fakeJudge([]) };
      const partial = await runEval(definition, { ...options, caseIds: ["skip-question", "promoted"], flags: { concurrency: "2" } });
      assert.deepEqual(partial.result.runs[0]!.cases.map((c) => [c.id, c.pass]), [["promoted", true], ["skip-question", true]]);
      assert.ok(partial.path.startsWith(join(root, "results", "partial")));
      await assert.rejects(runEval(definition, { ...options, caseIds: ["nope"] }), /nope/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
