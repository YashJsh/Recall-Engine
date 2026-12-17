import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  caseResult,
  missedMemories,
  retrievalEval,
  scoreRetrieval,
  sweepKind,
  type MemoryKind,
  type QueryObservation,
} from "../src/evals/retrieval.js";
import { runEval } from "../src/harness/run-eval.js";

const kindOf = new Map<string, MemoryKind>([["f1", "fact"], ["f2", "fact"], ["f3", "fact"], ["e1", "event"], ["e2", "event"]]);

function observation(overrides: Partial<QueryObservation>): QueryObservation {
  return {
    id: "q", split: "dev", query: "q", expected: [], tags: [],
    ranking: { fact: [], event: [] },
    prompt: { fact: [], event: [] },
    ...overrides,
  };
}

const hits = (...pairs: Array<[string, number]>) => pairs.map(([id, score]) => ({ id, score }));

describe("scoreRetrieval", () => {
  it("scores facts and episodes separately and together", () => {
    const observations = [
      observation({
        id: "a", expected: ["f1", "e1"],
        ranking: { fact: hits(["f2", 0.9], ["f1", 0.8]), event: hits(["e1", 0.7]) },
        prompt: { fact: ["f2", "f1"], event: [] },
      }),
      observation({
        id: "b", expected: ["f3"],
        ranking: { fact: hits(["f1", 0.9], ["f2", 0.8], ["f2b", 0.7], ["f2c", 0.6], ["f3", 0.5]), event: [] },
        prompt: { fact: ["f1"], event: ["e2"] },
      }),
    ];
    const metrics = scoreRetrieval(observations, kindOf);

    assert.equal(metrics["recall@3/facts"], 0.5); // a: found at rank 2; b: rank 5
    assert.equal(metrics["recall@5/facts"], 1);
    assert.equal(metrics["mrr/facts"], (1 / 2 + 1 / 5) / 2);
    assert.equal(metrics["mrr/episodes"], 1);
    assert.equal(metrics["reachedPrompt/facts"], 0.5);
    assert.equal(metrics["reachedPrompt/episodes"], 0);
    assert.equal(metrics["reachedPrompt/all"], 1 / 3);
    assert.equal(metrics["promptSize/facts"], 1.5);
    assert.equal(metrics["promptSize/episodes"], 0.5);
    assert.equal(metrics.negativesClean, null);
  });

  it("leaves a kind's metrics null when no query expects it, and scores negatives", () => {
    const metrics = scoreRetrieval([
      observation({ id: "clean", expected: [] }),
      observation({ id: "noisy", expected: [], prompt: { fact: ["f1"], event: [] } }),
    ], kindOf);
    assert.equal(metrics["recall@3/facts"], null);
    assert.equal(metrics["mrr/all"], null);
    assert.equal(metrics.negativesClean, 0.5);
  });
});

describe("missedMemories and caseResult", () => {
  it("reports each expected memory missing from the prompt with its rank and score", () => {
    const o = observation({
      expected: ["f1", "f2", "e1"],
      ranking: { fact: hits(["f3", 0.9], ["f1", 0.8], ["f2", 0.4]), event: [] },
      prompt: { fact: ["f3", "f1"], event: [] },
    });
    assert.deepEqual(missedMemories(o, kindOf), [
      { id: "f2", kind: "fact", rank: 3, score: 0.4 },
      { id: "e1", kind: "event", rank: null, score: null },
    ]);
    const result = caseResult(o, kindOf);
    assert.equal(result.pass, false);
    assert.deepEqual((result.actual as { unexpectedInPrompt: string[] }).unexpectedInPrompt, ["f3"]);
  });

  it("passes when every expected memory reached the prompt, extras allowed", () => {
    const o = observation({ expected: ["f1"], prompt: { fact: ["f2", "f1"], event: [] } });
    assert.equal(caseResult(o, kindOf).pass, true);
  });

  it("passes a negative query only with an empty prompt", () => {
    assert.equal(caseResult(observation({ expected: [] }), kindOf).pass, true);
    assert.equal(caseResult(observation({ expected: [], prompt: { fact: [], event: ["e1"] } }), kindOf).pass, false);
  });
});

describe("sweepKind", () => {
  const observations = [
    observation({ id: "a", expected: ["f1"], ranking: { fact: hits(["f1", 0.9], ["f2", 0.5]), event: [] } }),
    observation({ id: "b", expected: ["f2"], ranking: { fact: hits(["f1", 0.7], ["f2", 0.65]), event: [] } }),
    observation({ id: "neg", expected: [], ranking: { fact: hits(["f3", 0.55]), event: [] } }),
  ];

  it("replays top-k then threshold for every grid cell", () => {
    const sweep = sweepKind(observations, kindOf, "fact", { recall: 1, promptSize: 2 });
    const cell = (topK: number, threshold: number) => sweep.rows.find((r) => r.topK === topK && r.threshold === threshold)!;
    assert.deepEqual(cell(1, 0), { topK: 1, threshold: 0, recall: 0.5, promptSize: 1 });
    assert.deepEqual(cell(2, 0), { topK: 2, threshold: 0, recall: 1, promptSize: 5 / 3 });
    assert.deepEqual(cell(2, 0.6), { topK: 2, threshold: 0.6, recall: 1, promptSize: 1 });
  });

  it("recommends the best recall within the current prompt size, preferring smaller prompts", () => {
    const sweep = sweepKind(observations, kindOf, "fact", { recall: 1, promptSize: 5 / 3 });
    assert.equal(sweep.recommended?.recall, 1);
    assert.equal(sweep.recommended?.promptSize, 1);
    assert.equal(sweep.recommended?.threshold, 0.65);
  });

  it("has no recommendation when no query expects the kind", () => {
    assert.equal(sweepKind(observations, kindOf, "event", { recall: null, promptSize: 0 }).recommended, null);
  });
});

describe("retrieval eval", () => {
  it("runs once by default and reports misses and the sweep", async () => {
    const resultsDir = await mkdtemp(join(tmpdir(), "retrieval-results-"));
    try {
      const { result } = await runEval(retrievalEval, { split: "dev", resultsDir, flags: { sweep: true } });
      assert.equal(result.runs.length, 1);
      assert.equal(result.dataset.released, true);
      assert.ok(result.runs[0]!.cases.length >= 30);
      for (const name of ["recall@3/facts", "recall@5/episodes", "mrr/all", "reachedPrompt/facts", "reachedPrompt/episodes"]) {
        assert.equal(typeof result.metrics[name]?.mean, "number", name);
      }
      const report = retrievalEval.report!(result, { sweep: true });
      assert.match(report, /missed \(expected memories/);
      assert.match(report, /facts sweep/);
      assert.match(report, /episodes sweep/);
      assert.match(report, /recommended: topK \d+, threshold/);
      assert.doesNotMatch(retrievalEval.report!(result, {}), /sweep/);
    } finally {
      await rm(resultsDir, { recursive: true, force: true });
    }
  });
});
