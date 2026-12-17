import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRetryAfter, RateLimitError, withRateLimitRetry } from "../src/harness/retry.js";

describe("withRateLimitRetry", () => {
  it("retries 429s with growing waits, honouring Retry-After, then succeeds", async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await withRateLimitRetry(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("sdk 429"), { status: 429 });
      if (calls === 2) throw new RateLimitError("429", 5_000);
      return "ok";
    }, { baseDelayMs: 100, sleep: async (ms) => { waits.push(ms); } });

    assert.equal(result, "ok");
    assert.equal(calls, 3);
    assert.ok(waits[0]! >= 50 && waits[0]! <= 100);
    assert.equal(waits[1], 5_000);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    await assert.rejects(withRateLimitRetry(async () => {
      calls += 1;
      throw Object.assign(new Error("bad request"), { status: 400 });
    }, { sleep: async () => undefined }), /bad request/);
    assert.equal(calls, 1);
  });

  it("gives up after maxAttempts", async () => {
    let calls = 0;
    await assert.rejects(withRateLimitRetry(async () => {
      calls += 1;
      throw new RateLimitError("429");
    }, { maxAttempts: 3, sleep: async () => undefined }), RateLimitError);
    assert.equal(calls, 3);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    assert.equal(parseRetryAfter("2"), 2_000);
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6_000);
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(parseRetryAfter("soon"), undefined);
  });
});
