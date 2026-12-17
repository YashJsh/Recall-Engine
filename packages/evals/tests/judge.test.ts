import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createOpenAICompatibleJudge, JudgeError, parseVerdict } from "../src/judges/judge.js";

/** Fake chat completions endpoint: replies with the scripted contents in order and records requests. */
function fakeApi(replies: Array<string | { status: number; retryAfter?: string }>) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("unexpected judge call");
    if (typeof reply !== "string") {
      return new Response("rate limited", { status: reply.status, headers: reply.retryAfter ? { "retry-after": reply.retryAfter } : {} });
    }
    return Response.json({ choices: [{ message: { content: reply } }] });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

let cacheDir: string;
before(async () => { cacheDir = await mkdtemp(join(tmpdir(), "judge-cache-")); });
after(async () => { await rm(cacheDir, { recursive: true, force: true }); });

function judgeWith(fetchImpl: typeof fetch, dir = cacheDir) {
  return createOpenAICompatibleJudge({
    baseUrl: "https://judge.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    cacheDir: dir,
    fetch: fetchImpl,
    retry: { sleep: async () => undefined },
  });
}

describe("parseVerdict", () => {
  it("accepts exactly CORRECT or WRONG, after stripping think blocks and whitespace", () => {
    assert.equal(parseVerdict("CORRECT"), "CORRECT");
    assert.equal(parseVerdict(" WRONG\n"), "WRONG");
    assert.equal(parseVerdict("<think>\nThe answers match.\n</think>\n\nCORRECT"), "CORRECT");
  });

  it("treats anything else as a judge error", () => {
    for (const raw of ["Correct", "CORRECT.", "The answer is CORRECT", "", "<think>cut off", "CORRECT WRONG"]) {
      assert.throws(() => parseVerdict(raw), JudgeError, raw);
    }
  });
});

describe("OpenAI-compatible judge", () => {
  it("sends a temperature-0 request with thinking off and returns the verdict", async () => {
    const { fetchImpl, requests } = fakeApi(["<think></think>CORRECT"]);
    const result = await judgeWith(fetchImpl).judge("Where do I live?", "Pune", "You live in Pune.");

    assert.deepEqual(result, { verdict: "CORRECT", raw: "<think></think>CORRECT", cached: false });
    assert.equal(requests[0]?.url, "https://judge.example/v1/chat/completions");
    assert.equal(requests[0]?.body.model, "test-model");
    assert.equal(requests[0]?.body.temperature, 0);
    assert.equal(requests[0]?.body.reasoning_effort, "none");
  });

  it("makes no new call when re-run with the same inputs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "judge-cache-"));
    try {
      const { fetchImpl, requests } = fakeApi(["WRONG"]);
      const first = await judgeWith(fetchImpl, dir).judge("q", "expected", "actual");
      // A fresh judge instance (as in a new process) reads the verdict from disk.
      const second = await judgeWith(fetchImpl, dir).judge("q", "expected", "actual");

      assert.equal(requests.length, 1);
      assert.deepEqual([first.cached, second.cached], [false, true]);
      assert.deepEqual([second.verdict, second.raw], ["WRONG", "WRONG"]);
      assert.equal((await readdir(dir)).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("calls again when any input or the model changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "judge-cache-"));
    try {
      const { fetchImpl, requests } = fakeApi(["CORRECT", "CORRECT", "CORRECT"]);
      await judgeWith(fetchImpl, dir).judge("q", "e", "a");
      await judgeWith(fetchImpl, dir).judge("q", "e", "a2");
      await createOpenAICompatibleJudge({
        baseUrl: "https://judge.example/v1", apiKey: "k", model: "other-model", cacheDir: dir, fetch: fetchImpl,
      }).judge("q", "e", "a");
      assert.equal(requests.length, 3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not cache a reply that isn't a verdict", async () => {
    const dir = await mkdtemp(join(tmpdir(), "judge-cache-"));
    try {
      const { fetchImpl, requests } = fakeApi(["Maybe", "CORRECT"]);
      await assert.rejects(judgeWith(fetchImpl, dir).judge("q", "e", "a"), JudgeError);
      assert.equal((await judgeWith(fetchImpl, dir).judge("q", "e", "a")).verdict, "CORRECT");
      assert.equal(requests.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retries 429s", async () => {
    const { fetchImpl, requests } = fakeApi([{ status: 429, retryAfter: "1" }, "WRONG"]);
    assert.equal((await judgeWith(fetchImpl).judge("retry q", "e", "a")).verdict, "WRONG");
    assert.equal(requests.length, 2);
  });

  it("fails on other HTTP errors without retrying", async () => {
    const { fetchImpl, requests } = fakeApi([{ status: 500 }]);
    await assert.rejects(judgeWith(fetchImpl).judge("error q", "e", "a"), /HTTP 500/);
    assert.equal(requests.length, 1);
  });

  it("needs an API key", () => {
    assert.throws(() => createOpenAICompatibleJudge({ baseUrl: "x", apiKey: "", model: "m", cacheDir }), /API key/);
  });
});
