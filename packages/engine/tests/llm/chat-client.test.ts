import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  createChatClient,
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  llmSettingsFromEnv,
  LlmRequestError,
  parseJsonReply,
} from "../../src/llm/chat-client.js";
import { LlmSemanticFactComparator } from "../../src/semantic-memory/fact-comparator.js";
import { LlmSummaryGenerator } from "../../src/transcript/llm-summary-generator.js";

const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function clientReturning(content: string, finishReason = "stop") {
  return { chat: { completions: { create: async () => ({ choices: [{ message: { content }, finish_reason: finishReason }] }) } } };
}

describe("llmSettingsFromEnv", () => {
  it("defaults to gpt-oss-120b on Bedrock and requires a key", () => {
    assert.deepEqual(llmSettingsFromEnv("x", { RECALL_LLM_API_KEY: "k" }), {
      baseUrl: DEFAULT_LLM_BASE_URL, apiKey: "k", model: DEFAULT_LLM_MODEL,
    });
    assert.equal(DEFAULT_LLM_MODEL, "openai.gpt-oss-120b");
    assert.throws(() => llmSettingsFromEnv("extract facts", { GROQ_API_KEY: "g" }), /RECALL_LLM_API_KEY must be set to extract facts/);
  });

  it("uses the configured URL and model", () => {
    const settings = llmSettingsFromEnv("x", {
      RECALL_LLM_BASE_URL: "https://api.groq.com/openai/v1", RECALL_LLM_API_KEY: "k", RECALL_LLM_MODEL: "openai/gpt-oss-120b",
    });
    assert.equal(settings.baseUrl, "https://api.groq.com/openai/v1");
    assert.equal(settings.model, "openai/gpt-oss-120b");
  });
});

describe("createChatClient", () => {
  it("posts the request to <base>/chat/completions with a bearer key", async () => {
    const { impl, calls } = fakeFetch(200, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    const client = createChatClient({ baseUrl: "https://llm.test/v1/", apiKey: "secret", fetch: impl });

    const response = await client.chat.completions.create(request);

    assert.equal(response.choices[0]?.message.content, "ok");
    assert.equal(calls[0]?.url, "https://llm.test/v1/chat/completions");
    assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, "Bearer secret");
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), request);
  });

  it("throws an error with status 429 and Retry-After for a rate limit", async () => {
    const { impl } = fakeFetch(429, "slow down", { "retry-after": "7" });
    const client = createChatClient({ baseUrl: "https://llm.test/v1", apiKey: "k", fetch: impl });

    await assert.rejects(client.chat.completions.create(request), (error: unknown) => {
      assert.ok(error instanceof LlmRequestError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 7000);
      assert.match(error.message, /HTTP 429: slow down/);
      return true;
    });
  });

  it("throws with the HTTP status for other failures", async () => {
    const { impl } = fakeFetch(403, "forbidden");
    const client = createChatClient({ baseUrl: "https://llm.test/v1", apiKey: "k", fetch: impl });

    await assert.rejects(client.chat.completions.create(request), { status: 403 });
  });

  for (const [name, startsReply] of [["never replies", false], ["stops midway through its reply", true]] as const) {
    it(`gives up when the server ${name}`, async () => {
      const server = createServer((_request, response) => {
        if (startsReply) response.write('{"choices": [');
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const client = createChatClient({
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "k", timeoutMs: 200,
        });
        await assert.rejects(client.chat.completions.create(request), {
          name: "LlmRequestError", status: 408, message: "LLM request timed out after 0.2s",
        });
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  }
});

describe("parseJsonReply", () => {
  it("parses plain JSON and JSON wrapped in a code block", () => {
    assert.deepEqual(parseJsonReply('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJsonReply('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(parseJsonReply('  ```\n{"a":1}```  '), { a: 1 });
  });

  it("still rejects a reply that isn't JSON", () => {
    assert.throws(() => parseJsonReply("```json\nnot json\n```"), SyntaxError);
    assert.throws(() => parseJsonReply('Here you go: {"a":1}'), SyntaxError);
  });
});

describe("LlmSemanticFactComparator", () => {
  const existing = [{ id: "m1", content: "The user lives in Pune.", category: "identity_personal_life" as const }];
  const candidate = { content: "The user lives in Mumbai.", category: "identity_personal_life" as const };

  it("parses a decision wrapped in a code block", async () => {
    const comparator = new LlmSemanticFactComparator({
      client: clientReturning('```json\n{"action":"update","existingMemoryId":"m1"}\n```'),
    });
    assert.deepEqual(await comparator.compare(candidate, existing), { action: "update", existingMemoryId: "m1" });
  });

  it("needs no key when there are no similar facts to compare", async () => {
    const configured = process.env.RECALL_LLM_API_KEY;
    delete process.env.RECALL_LLM_API_KEY;
    try {
      const comparator = new LlmSemanticFactComparator();
      assert.deepEqual(await comparator.compare(candidate, []), { action: "new", existingMemoryId: null });
      await assert.rejects(comparator.compare(candidate, existing), /RECALL_LLM_API_KEY must be set/);
    } finally {
      if (configured !== undefined) process.env.RECALL_LLM_API_KEY = configured;
    }
  });

  it("rejects a cut-off decision", async () => {
    const comparator = new LlmSemanticFactComparator({ client: clientReturning('{"action":"new","existingMemoryId":null}', "length") });
    await assert.rejects(comparator.compare(candidate, existing), /cut off/);
  });
});

describe("LlmSummaryGenerator", () => {
  it("returns the trimmed summary and rejects a cut-off one", async () => {
    const input = { messages: [{ sequenceNo: 1, role: "user", content: "I like tea." }] };
    assert.equal(await new LlmSummaryGenerator({ client: clientReturning(" The user likes tea. ") }).generate(input), "The user likes tea.");
    await assert.rejects(new LlmSummaryGenerator({ client: clientReturning("The user", "length") }).generate(input), /cut off/);
  });
});
