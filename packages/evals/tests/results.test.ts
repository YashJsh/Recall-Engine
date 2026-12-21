import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareResults, formatSummary, resultFileName, type EvalResultFile } from "../src/harness/results.js";

function result(overrides: Partial<EvalResultFile> = {}, recall = 0.8): EvalResultFile {
  return {
    eval: "demo",
    id: "id",
    createdAt: "2026-12-17T10:00:00.000Z",
    gitSha: "abc",
    gitDirty: false,
    split: "dev",
    dataset: { name: "demo", version: "v1", hash: "h1", released: true },
    models: { judge: null, extractor: null },
    engineConfig: { options: {}, env: {} },
    metrics: { recall: { mean: recall, spread: 0, min: recall, max: recall, perRun: [recall] } },
    runs: [],
    ...overrides,
  };
}

describe("compareResults", () => {
  it("reports the change in each metric's mean", () => {
    const comparison = compareResults(result({}, 0.9), { file: "old.json", result: result({}, 0.8) });
    assert.ok(comparison.comparable);
    assert.equal(comparison.metrics[0]?.name, "recall");
    assert.ok(Math.abs(comparison.metrics[0]!.change! - 0.1) < 1e-12);
  });

  it("refuses to compare across dataset versions", () => {
    const previous = result({ dataset: { name: "demo", version: "v1", hash: "h1", released: true } });
    const current = result({ dataset: { name: "demo", version: "v2", hash: "h2", released: true } });
    const comparison = compareResults(current, { file: "old.json", result: previous });
    assert.equal(comparison.comparable, false);
    assert.match(!comparison.comparable ? comparison.reason : "", /demo\/v1 to demo\/v2/);
  });

  it("refuses to compare when an unreleased version's content changed", () => {
    const previous = result({ dataset: { name: "demo", version: "v1", hash: "h1", released: false } });
    const current = result({ dataset: { name: "demo", version: "v1", hash: "h2", released: false } });
    assert.equal(compareResults(current, { file: "old.json", result: previous }).comparable, false);
  });

  it("has nothing to compare on a first run", () => {
    assert.deepEqual(compareResults(result(), null), { comparable: false, previousFile: null, reason: "no previous result" });
  });
});

describe("formatSummary", () => {
  it("prints mean ± spread with the previous value and change", () => {
    const current = result({}, 0.9);
    const text = formatSummary(current, compareResults(current, { file: "old.json", result: result({}, 0.8) }));
    assert.match(text, /recall\s+0\.900 ± 0\.000\s+0\.800\s+\+0\.100/);
    assert.match(text, /compared with old\.json/);
  });
});

describe("resultFileName", () => {
  it("is <date>-<HHMM>-<eval>-<split>.json, so same-day runs don't overwrite each other", () => {
    assert.equal(resultFileName(result()), "2026-12-17-1000-demo-dev.json");
  });
});
