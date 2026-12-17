import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  f1Score,
  mean,
  meanReciprocalRank,
  p50,
  p95,
  percentile,
  precisionRecallF1,
  recallAtK,
  reciprocalRank,
  summarizeRuns,
} from "../src/metrics/index.js";

describe("precisionRecallF1", () => {
  it("scores partial overlap", () => {
    const scores = precisionRecallF1(["a", "b", "c", "d"], ["a", "b", "x"]);
    assert.equal(scores.truePositives, 2);
    assert.equal(scores.falsePositives, 1);
    assert.equal(scores.falseNegatives, 2);
    assert.equal(scores.precision, 2 / 3);
    assert.equal(scores.recall, 0.5);
    assert.equal(scores.f1, (2 * (2 / 3) * 0.5) / (2 / 3 + 0.5));
  });

  it("scores a perfect match as 1", () => {
    assert.deepEqual(precisionRecallF1(["a", "b"], ["b", "a"]), {
      precision: 1, recall: 1, f1: 1, truePositives: 2, falsePositives: 0, falseNegatives: 0,
    });
  });

  it("ignores duplicate IDs", () => {
    const scores = precisionRecallF1(["a", "a"], ["a", "a", "b"]);
    assert.equal(scores.precision, 0.5);
    assert.equal(scores.recall, 1);
  });

  it("scores nothing expected and nothing output as 1", () => {
    const scores = precisionRecallF1([], []);
    assert.deepEqual([scores.precision, scores.recall, scores.f1], [1, 1, 1]);
  });

  it("scores output when nothing was expected as precision 0, F1 0", () => {
    const scores = precisionRecallF1([], ["a"]);
    assert.deepEqual([scores.precision, scores.recall, scores.f1], [0, 1, 0]);
  });

  it("scores no output when something was expected as recall 0, F1 0", () => {
    const scores = precisionRecallF1(["a"], []);
    assert.deepEqual([scores.precision, scores.recall, scores.f1], [1, 0, 0]);
  });

  it("scores no overlap as 0", () => {
    const scores = precisionRecallF1(["a"], ["b"]);
    assert.deepEqual([scores.precision, scores.recall, scores.f1], [0, 0, 0]);
  });
});

describe("f1Score", () => {
  it("is 0 when both inputs are 0", () => assert.equal(f1Score(0, 0), 0));
});

describe("recallAtK", () => {
  it("counts relevant IDs within the first k", () => {
    assert.equal(recallAtK(["x", "a", "y", "b"], ["a", "b"], 2), 0.5);
    assert.equal(recallAtK(["x", "a", "y", "b"], ["a", "b"], 4), 1);
  });

  it("is 0 with no output", () => assert.equal(recallAtK([], ["a"], 3), 0));

  it("is null with nothing relevant", () => assert.equal(recallAtK(["a"], [], 3), null));

  it("handles k larger than the ranking", () => assert.equal(recallAtK(["a"], ["a"], 10), 1));

  it("rejects a k below 1", () => assert.throws(() => recallAtK(["a"], ["a"], 0)));
});

describe("reciprocalRank and meanReciprocalRank", () => {
  it("uses the rank of the first relevant ID", () => {
    assert.equal(reciprocalRank(["a", "b"], ["a"]), 1);
    assert.equal(reciprocalRank(["x", "y", "a", "b"], ["b", "a"]), 1 / 3);
  });

  it("is 0 when no relevant ID is ranked, including with no output", () => {
    assert.equal(reciprocalRank(["x"], ["a"]), 0);
    assert.equal(reciprocalRank([], ["a"]), 0);
  });

  it("is null with nothing relevant", () => assert.equal(reciprocalRank(["a"], []), null));

  it("averages ranks, skipping nulls", () => {
    assert.equal(meanReciprocalRank([1, 0.5, null, 0]), 0.5);
    assert.equal(meanReciprocalRank([null]), null);
    assert.equal(meanReciprocalRank([]), null);
  });
});

describe("mean", () => {
  it("skips nulls and is null when empty", () => {
    assert.equal(mean([1, null, 3]), 2);
    assert.equal(mean([]), null);
  });
});

describe("percentile", () => {
  const latencies = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

  it("uses nearest rank", () => {
    assert.equal(p50(latencies), 50);
    assert.equal(p95(latencies), 100);
    assert.equal(percentile(latencies, 0), 10);
    assert.equal(percentile(latencies, 100), 100);
  });

  it("does not depend on input order", () => assert.equal(p50([30, 10, 20]), 20));

  it("returns the only value for a single sample", () => {
    assert.equal(p50([7]), 7);
    assert.equal(p95([7]), 7);
  });

  it("is null with no samples", () => assert.equal(p95([]), null));

  it("rejects p outside 0–100", () => assert.throws(() => percentile([1], 101)));
});

describe("summarizeRuns", () => {
  it("reports mean and sample standard deviation", () => {
    const summary = summarizeRuns([0.5, 0.7, 0.9]);
    assert.ok(summary);
    assert.ok(Math.abs(summary.mean - 0.7) < 1e-12);
    assert.ok(Math.abs(summary.spread - 0.2) < 1e-12);
    assert.equal(summary.min, 0.5);
    assert.equal(summary.max, 0.9);
    assert.deepEqual(summary.perRun, [0.5, 0.7, 0.9]);
  });

  it("has zero spread for one run", () => assert.equal(summarizeRuns([0.4])?.spread, 0));

  it("skips runs without the metric but keeps their place", () => {
    const summary = summarizeRuns([1, null]);
    assert.equal(summary?.mean, 1);
    assert.deepEqual(summary?.perRun, [1, null]);
  });

  it("is null when no run has the metric", () => assert.equal(summarizeRuns([null, null]), null));
});
