import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmSemanticFactExtractor, type ExtractionInput } from "../../src/extraction/extractor.js";
import { EXTRACTION_PROMPT } from "../../src/prompts/extraction.js";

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

const nothing = "[]";

/** One memory in the prompt's reply format. */
const memory = (overrides: Record<string, unknown> = {}) => ({
  type: "fact",
  text: "The user lives in Pune.",
  category: "Identity & Personal Life",
  source_message_id: "user-1",
  happened_at: null,
  stated_at: null,
  valid_until: null,
  durability: 0.9,
  ...overrides,
});
const reply = (...memories: unknown[]) => JSON.stringify(memories);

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
  it("reads the reply into candidates that cite the target message", async () => {
    const extractor = extractorReturning(reply(
      memory({ text: " The user chose Redis for working memory. ", category: "Projects & Instructions", source_message_id: "user-2", durability: 0.85 }),
      memory({ type: "event", text: "The user was promoted on 2026-11-20.", category: "Career & Education", source_message_id: "user-2", happened_at: "2026-11-20" }),
      memory({ text: "The user expects to be on bed rest until 2027-01-26.", source_message_id: "user-2", valid_until: "2027-01-26" }),
    ));

    assert.deepEqual(await extractor.extract(confirmationInput), [
      { content: "The user chose Redis for working memory.", category: "projects_instructions", kind: "fact", durability: 0.85, occurredAt: null, validUntil: null, sourceMessageId: "user-2" },
      { content: "The user was promoted on 2026-11-20.", category: "career_education", kind: "event", durability: 0.9, occurredAt: new Date("2026-11-20T00:00:00Z"), validUntil: null, sourceMessageId: "user-2" },
      { content: "The user expects to be on bed rest until 2027-01-26.", category: "identity_personal_life", kind: "fact", durability: 0.9, occurredAt: null, validUntil: new Date("2027-01-26T00:00:00Z"), sourceMessageId: "user-2" },
    ]);
  });

  it("knows all six categories the prompt offers", async () => {
    const labels = [...EXTRACTION_PROMPT.matchAll(/^- "([^"]+ & [^"]+)":/gm)].map((match) => match[1]);
    assert.equal(labels.length, 6);

    const candidates = await extractorReturning(reply(...labels.map((category) => memory({ category }))))
      .extract(single("user-1", "I live in Pune."));

    assert.equal(new Set(candidates.map(({ category }) => category)).size, 6);
  });

  it("sends the messages in order, marking each target with the date it was written", async () => {
    let request: unknown;
    const extractor = extractorReturning(nothing, (params) => {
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

  it("sends the prompt exactly as written, with no extra format instructions", async () => {
    let params: CreateParams | undefined;
    await extractorReturning(nothing, (sent) => { params = sent; }).extract(confirmationInput);

    assert.equal(params?.messages[0]?.content, EXTRACTION_PROMPT);
    assert.equal(params?.response_format, undefined);
  });

  it("returns a candidate citing a non-target message as-is, for the caller to skip", async () => {
    const [candidate] = await extractorReturning(reply(memory({ source_message_id: "user-1" }))).extract(confirmationInput);

    assert.equal(candidate?.sourceMessageId, "user-1");
  });

  it("fills in a missing message ID when there is one target, and rejects the reply when there are more", async () => {
    const batch: ExtractionInput = {
      messages: [
        { id: "user-1", role: "user", content: "I live in Pune." },
        { id: "user-2", role: "user", content: "I like tea." },
      ],
      targets: ["user-1", "user-2"].map((id) => ({ id, writtenAt: new Date("2026-11-25T10:00:00Z") })),
    };
    for (const missing of [undefined, null, ""]) {
      const extractor = extractorReturning(reply(memory({ source_message_id: missing })));

      const [candidate] = await extractor.extract(single("user-1", "I live in Pune."));
      assert.equal(candidate?.sourceMessageId, "user-1");
      await assert.rejects(extractor.extract(batch), /without the ID of the message/);
    }
  });

  it("reads an empty date written as text the same as null", async () => {
    const [candidate] = await extractorReturning(reply(memory({ happened_at: "null", valid_until: "" })))
      .extract(single("user-1", "I live in Pune."));

    assert.equal(candidate?.occurredAt, null);
    assert.equal(candidate?.validUntil, null);
  });

  it("parses a reply wrapped in a code block, as Bedrock's gpt-oss-120b returns them", async () => {
    const extractor = extractorReturning(`\`\`\`json\n${reply(memory())}\n\`\`\``);

    assert.equal((await extractor.extract(single("user-1", "I live in Pune.")))[0]?.content, "The user lives in Pune.");
  });

  it("returns no candidates when nothing is worth remembering", async () => {
    const extractor = extractorReturning(nothing);

    assert.deepEqual(await extractor.extract(single("user-1", "Give me a fun fact today.")), []);
  });

  it("rejects malformed JSON, other shapes, unknown categories or types, and bad durability or dates", async () => {
    const input = single("user-1", "I live in Pune.");
    const rejects = (overrides: Record<string, unknown>) => assert.rejects(
      extractorReturning(reply(memory(overrides))).extract(input), /invalid semantic fact candidate/, JSON.stringify(overrides),
    );

    await assert.rejects(extractorReturning("not json").extract(input), /invalid JSON/);
    await assert.rejects(extractorReturning("```json\n[\n```").extract(input), /invalid JSON/);
    await assert.rejects(extractorReturning(JSON.stringify({ facts: [] })).extract(input), /must be a JSON array/);
    await assert.rejects(extractorReturning(reply("text")).extract(input), /invalid semantic fact candidate/);
    await rejects({ text: " " });
    await rejects({ category: "profile" });
    await rejects({ type: "opinion" });
    await rejects({ durability: 1.5 });
    await rejects({ durability: "high" });
    await rejects({ happened_at: "yesterday" });
    await rejects({ happened_at: "2026-02-30" });
    await rejects({ valid_until: "in two months" });
  });

  it("rejects an answer the model was cut off from finishing, even when its JSON parses", async () => {
    await assert.rejects(
      extractorReturning(reply(memory()), undefined, "length").extract(single("user-1", "I live in Pune.")),
      /cut off at the model's output limit/,
    );
  });

  it("sends no output token limit", async () => {
    let sent: CreateParams | undefined;
    await extractorReturning(nothing, (params) => { sent = params; }).extract(single("user-1", "I live in Pune."));

    assert.ok(sent);
    assert.equal("max_completion_tokens" in sent, false);
    assert.equal("max_tokens" in sent, false);
  });
});
