import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { readOptions } from "../../src/engine/options.js";

const ENV_NAMES = [
  "RECALL_SEMANTIC_MEMORY_TOP_K",
  "RECALL_SEMANTIC_MEMORY_SCORE_THRESHOLD",
  "RECALL_EPISODIC_MEMORY_TOP_K",
  "RECALL_EPISODIC_MEMORY_SCORE_THRESHOLD",
];
const saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

function clearEnv() {
  for (const name of ENV_NAMES) delete process.env[name];
}

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("readOptions retrieval settings", () => {
  it("defaults to semantic top 5 / 0.5 and episodic top 3 / 0.6", () => {
    clearEnv();
    const options = readOptions({});
    assert.deepEqual(options.semanticRetrieval, { limit: 5, scoreThreshold: 0.5 });
    assert.deepEqual(options.episodeRetrieval, { limit: 3, scoreThreshold: 0.6 });
  });

  it("reads environment variables per memory kind", () => {
    clearEnv();
    process.env.RECALL_SEMANTIC_MEMORY_TOP_K = "7";
    process.env.RECALL_SEMANTIC_MEMORY_SCORE_THRESHOLD = "0.4";
    process.env.RECALL_EPISODIC_MEMORY_TOP_K = "2";
    process.env.RECALL_EPISODIC_MEMORY_SCORE_THRESHOLD = "0.8";
    const options = readOptions({});
    assert.deepEqual(options.semanticRetrieval, { limit: 7, scoreThreshold: 0.4 });
    assert.deepEqual(options.episodeRetrieval, { limit: 2, scoreThreshold: 0.8 });
  });

  it("prefers explicit values over environment variables", () => {
    clearEnv();
    process.env.RECALL_EPISODIC_MEMORY_TOP_K = "2";
    const options = readOptions({ episodicMemoryTopK: 9, semanticMemoryScoreThreshold: 0.1 });
    assert.equal(options.episodeRetrieval.limit, 9);
    assert.equal(options.semanticRetrieval.scoreThreshold, 0.1);
  });

  it("rejects invalid values, naming the environment variable", () => {
    clearEnv();
    assert.throws(() => readOptions({ semanticMemoryTopK: 0 }), /RECALL_SEMANTIC_MEMORY_TOP_K must be a positive integer/);
    assert.throws(() => readOptions({ episodicMemoryScoreThreshold: 1.5 }), /RECALL_EPISODIC_MEMORY_SCORE_THRESHOLD must be a number between 0 and 1/);
    process.env.RECALL_EPISODIC_MEMORY_TOP_K = "abc";
    assert.throws(() => readOptions({}), /RECALL_EPISODIC_MEMORY_TOP_K must be a positive integer/);
  });
});

describe("readOptions extraction retries", () => {
  it("defaults to waits of 1, 2, 4 and 8 minutes", () => {
    assert.deepEqual(readOptions({}).extractionRetryDelaysMs, [60_000, 120_000, 240_000, 480_000]);
  });

  it("accepts no retries and rejects invalid waits", () => {
    assert.deepEqual(readOptions({ extractionRetryDelaysMs: [] }).extractionRetryDelaysMs, []);
    assert.throws(() => readOptions({ extractionRetryDelaysMs: [-1] }), /extractionRetryDelaysMs/);
    assert.throws(() => readOptions({ extractionRetryDelaysMs: [Number.NaN] }), /extractionRetryDelaysMs/);
  });
});
