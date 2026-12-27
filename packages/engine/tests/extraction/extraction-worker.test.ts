import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it } from "node:test";
import { ExtractionWorker, type ExtractionSource } from "../../src/extraction/extraction-worker.js";

const alice = { tenantId: "t1", userId: "alice" };
const bob = { tenantId: "t2", userId: "bob" };
const nothing = { processed: [], failed: [] };

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting");
    await sleep(2);
  }
}

describe("ExtractionWorker", () => {
  it("runs at once, then waits pollMs after each run finishes, so runs never overlap", async () => {
    let running = 0;
    let mostAtOnce = 0;
    const starts: number[] = [];
    const ends: number[] = [];
    const worker = new ExtractionWorker({
      listUsers: async () => [alice],
      async process() {
        starts.push(Date.now());
        mostAtOnce = Math.max(mostAtOnce, ++running);
        await sleep(60);
        running -= 1;
        ends.push(Date.now());
        return nothing;
      },
    }, { pollMs: 30, log: () => undefined });
    const createdAt = Date.now();
    await until(() => ends.length === 3);
    await worker.stop();

    assert.ok(starts[0]! - createdAt < 25, "the first run doesn't wait");
    assert.equal(mostAtOnce, 1);
    assert.ok(starts[1]! - ends[0]! >= 28, `waited ${starts[1]! - ends[0]!} ms`);
  });

  it("logs a failed poll and keeps polling", async () => {
    const logs: string[] = [];
    let polls = 0;
    let processed = 0;
    const worker = new ExtractionWorker({
      async listUsers() {
        polls += 1;
        if (polls === 1) throw new Error("database is down");
        return [alice];
      },
      async process() {
        processed += 1;
        return nothing;
      },
    }, { pollMs: 1, log: (message) => logs.push(message) });
    await until(() => processed > 0);
    await worker.stop();

    assert.deepEqual(logs, ["extraction poll failed: database is down"]);
  });

  it("processes every listed user, and one user's failure doesn't hold back the next", async () => {
    const logs: string[] = [];
    const seen: string[] = [];
    const worker = new ExtractionWorker({
      listUsers: async () => [alice, bob],
      async process({ userId }) {
        seen.push(userId);
        if (userId === "alice") throw new Error("boom");
        return {
          processed: [{ messageIds: ["m1", "m2"], conversationId: "c1", result: { savedFacts: [], savedEpisodes: [], skipped: [] } as never }],
          failed: [{ messageIds: ["m3"], conversationId: "c1", error: "LLM unavailable" }],
        };
      },
    }, { pollMs: 60_000, log: (message) => logs.push(message) });
    await until(() => logs.length === 3);
    await worker.stop();

    assert.deepEqual(seen, ["alice", "bob"]);
    assert.deepEqual(logs, [
      "extraction poll failed for user alice: boom",
      "extracted memories from 2 messages of user bob",
      "extraction failed for 1 message of user bob, left pending: LLM unavailable",
    ]);
  });

  it("stops at once while waiting for the next poll", async () => {
    let runs = 0;
    const worker = new ExtractionWorker({
      listUsers: async () => { runs += 1; return []; },
      process: async () => nothing,
    }, { pollMs: 60_000 });
    await sleep(10);
    const before = Date.now();

    assert.equal(await worker.stop(), true);
    assert.ok(Date.now() - before < 1_000);
    assert.equal(runs, 1);
  });

  it("stop waits for the current run up to the timeout and starts no other user", async () => {
    const seen: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const source: ExtractionSource = {
      listUsers: async () => [alice, bob],
      async process({ userId }) {
        seen.push(userId);
        await gate;
        return nothing;
      },
    };
    const worker = new ExtractionWorker(source, { pollMs: 1 });
    await until(() => seen.length === 1);

    assert.equal(await worker.stop(20), false, "still running at the timeout");
    finish();
    assert.equal(await worker.stop(), true);
    assert.deepEqual(seen, ["alice"]);
  });

  it("rejects a pollMs that isn't a usable wait", () => {
    const source: ExtractionSource = { listUsers: async () => [], process: async () => nothing };
    for (const pollMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new ExtractionWorker(source, { pollMs }), /pollMs must be/);
    }
  });
});
