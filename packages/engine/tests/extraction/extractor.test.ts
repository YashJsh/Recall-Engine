import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmSemanticFactExtractor, type ExtractionInput } from "../../src/extraction/extractor.js";

type CreateParams = { messages: Array<{ role: string; content: unknown }>; max_completion_tokens?: number; response_format?: unknown };

function extractorReturning(
  content: string,
  capture?: (params: CreateParams) => void,
  finishReason: string = "stop",
) {
  return new LlmSemanticFactExtractor({
    client: {
      chat: {
        completions: {
          create: async (params) => {
            capture?.(params as unknown as CreateParams);
            return { choices: [{ message: { content }, finish_reason: finishReason }] };
          },
        },
      },
    },
  });
}

const emptyFacts = JSON.stringify({ facts: [] });

const confirmationInput: ExtractionInput = {
  messages: [
    { id: "user-1", role: "user", content: "Which should I use?" },
    { id: "assistant-1", role: "assistant", content: "Redis may fit your use case." },
    { id: "user-2", role: "user", content: "Yes, let's use Redis." },
  ],
  targets: [{ id: "user-2", writtenAt: new Date("2026-11-25T10:00:00Z") }],
};

const single = (id: string, content: string): ExtractionInput => ({
  messages: [{ id, role: "user", content }],
  targets: [{ id, writtenAt: new Date("2026-11-25T10:00:00Z") }],
});

describe("LlmSemanticFactExtractor", () => {
  it("returns classified candidates that cite the target message", async () => {
    const candidate = {
      content: "The user chose Redis for working memory.",
      category: "preference",
      kind: "fact",
      durability: 0.85,
      occurredAt: "",
      sourceMessageId: "user-2",
    };
    const extractor = extractorReturning(JSON.stringify({ facts: [candidate] }));

    assert.deepEqual(await extractor.extract(confirmationInput), [{ ...candidate, occurredAt: null }]);
  });

  it("sends the messages in order, marking each target with the date it was written", async () => {
    let request: unknown;
    const extractor = extractorReturning(emptyFacts, (params) => {
      request = JSON.parse(params.messages[1]?.content as string);
    });

    await extractor.extract({
      messages: [
        { id: "user-1", role: "user", content: "I ran a race yesterday." },
        { id: "assistant-1", role: "assistant", content: "Congrats!" },
        { id: "user-2", role: "user", content: "And I got promoted today." },
      ],
      targets: [
        { id: "user-1", writtenAt: new Date("2026-11-20T09:00:00Z") },
        { id: "user-2", writtenAt: new Date("2026-11-25T10:00:00Z") },
      ],
    });

    assert.deepEqual(request, {
      messages: [
        { id: "user-1", role: "user", content: "I ran a race yesterday.", target: true, date: "2026-11-20", weekday: "Friday" },
        { id: "assistant-1", role: "assistant", content: "Congrats!" },
        { id: "user-2", role: "user", content: "And I got promoted today.", target: true, date: "2026-11-25", weekday: "Wednesday" },
      ],
    });
  });

  it("instructs the model to judge durability and skip requests, events and task details", async () => {
    let systemPrompt = "";
    const extractor = extractorReturning(emptyFacts, (params) => {
      systemPrompt = params.messages[0]?.content as string;
    });

    await extractor.extract(confirmationInput);

    assert.match(systemPrompt, /still be true and useful weeks from now/i);
    assert.match(systemPrompt, /fun fact today.*request/i);
    assert.match(systemPrompt, /marathon.*2026-11-24.*event/i);
    assert.match(systemPrompt, /current task.*task/i);
    assert.match(systemPrompt, /vegetarian.*fact/i);
    assert.match(systemPrompt, /relative dates/i);
    assert.match(systemPrompt, /standalone statement/i);
    assert.match(systemPrompt, /Do not output.*confirmation/i);
    assert.match(systemPrompt, /cite the specific target message/i);
  });

  it("parses an event's occurredAt as a UTC date and asks the model for it", async () => {
    let systemPrompt = "";
    const extractor = extractorReturning(JSON.stringify({ facts: [{
      content: "The user won first prize in a 15km marathon on 2026-11-24.",
      category: "profile",
      kind: "event",
      durability: 0.4,
      occurredAt: "2026-11-24",
      sourceMessageId: "user-2",
    }] }), (params) => { systemPrompt = params.messages[0]?.content as string; });

    const [event] = await extractor.extract(confirmationInput);

    assert.equal(event?.occurredAt?.toISOString(), "2026-11-24T00:00:00.000Z");
    assert.match(systemPrompt, /occurredAt/);
    assert.match(systemPrompt, /coffee.*trivial/i);
  });

  it("returns a candidate citing a non-target message as-is, for the caller to skip", async () => {
    const extractor = extractorReturning(JSON.stringify({ facts: [{
      content: "The user asked which store to use.",
      category: "project_fact",
      kind: "fact",
      durability: 0.9,
      occurredAt: "",
      sourceMessageId: "user-1",
    }] }));

    const [candidate] = await extractor.extract(confirmationInput);

    assert.equal(candidate?.sourceMessageId, "user-1");
  });

  it("parses facts wrapped in a code block, as Bedrock's gpt-oss-120b returns them", async () => {
    const fact = { content: "The user lives in Pune.", category: "profile", kind: "fact", durability: 0.9, occurredAt: "", sourceMessageId: "user-1" };
    const extractor = extractorReturning(`\`\`\`json\n${JSON.stringify({ facts: [fact] })}\n\`\`\``);

    assert.deepEqual(await extractor.extract(single("user-1", "I live in Pune.")), [{ ...fact, occurredAt: null }]);
  });

  it("asks for JSON matching the facts schema in the prompt, not with response_format", async () => {
    let params: CreateParams | undefined;
    await extractorReturning(emptyFacts, (sent) => { params = sent; }).extract(confirmationInput);

    assert.equal(params?.response_format, undefined);
    const prompt = params?.messages[0]?.content as string;
    assert.match(prompt, /Reply with only a JSON object/);
    assert.match(prompt, /"required":\["content","category","kind","durability","occurredAt","sourceMessageId"\]/);
  });

  it("returns no candidates when nothing is worth remembering", async () => {
    const extractor = extractorReturning(emptyFacts);

    assert.deepEqual(await extractor.extract(single("user-1", "Give me a fun fact today.")), []);
  });

  it("rejects malformed JSON, unknown categories or kinds, and out-of-range durability", async () => {
    const input = single("user-1", "I live in Pune.");
    const base = {
      content: "The user lives in Pune.",
      category: "profile",
      kind: "fact",
      durability: 0.9,
      occurredAt: "",
      sourceMessageId: "user-1",
    };
    const withFact = (fact: Record<string, unknown>) => extractorReturning(JSON.stringify({ facts: [fact] }));

    await assert.rejects(extractorReturning("not json").extract(input), /invalid JSON/);
    await assert.rejects(extractorReturning("```json\n{\"facts\": [\n```").extract(input), /invalid JSON/);
    await assert.rejects(withFact({ ...base, category: "location" }).extract(input), /invalid semantic fact candidate/);
    await assert.rejects(withFact({ ...base, kind: "opinion" }).extract(input), /invalid semantic fact candidate/);
    await assert.rejects(withFact({ ...base, durability: 1.5 }).extract(input), /invalid semantic fact candidate/);
    await assert.rejects(withFact({ ...base, durability: "high" }).extract(input), /invalid semantic fact candidate/);
    await assert.rejects(withFact({ ...base, occurredAt: "yesterday" }).extract(input), /invalid semantic fact candidate/);
    await assert.rejects(withFact({ ...base, occurredAt: "2026-02-30" }).extract(input), /invalid semantic fact candidate/);
  });

  it("rejects an answer the model was cut off from finishing, even when its JSON parses", async () => {
    const partial = JSON.stringify({ facts: [{
      content: "The user lives in Pune.", category: "profile", kind: "fact", durability: 0.9, occurredAt: "", sourceMessageId: "user-1",
    }] });

    await assert.rejects(
      extractorReturning(partial, undefined, "length").extract(single("user-1", "I live in Pune.")),
      /cut off at the output token limit/,
    );
  });

  it("gives the model more output room as the batch grows", async () => {
    const caps: number[] = [];
    const extractor = extractorReturning(emptyFacts, (params) => { caps.push(params.max_completion_tokens ?? 0); });
    const batch = (size: number): ExtractionInput => ({
      messages: Array.from({ length: size }, (_, i) => ({ id: `user-${i}`, role: "user" as const, content: `Message ${i}` })),
      targets: Array.from({ length: size }, (_, i) => ({ id: `user-${i}`, writtenAt: new Date("2026-11-25T10:00:00Z") })),
    });

    await extractor.extract(batch(1));
    await extractor.extract(batch(10));
    await extractor.extract(batch(40));

    assert.deepEqual(caps, [1300, 4000, 8192]);
  });
});
