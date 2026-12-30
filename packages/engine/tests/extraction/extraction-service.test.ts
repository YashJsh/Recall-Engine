import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { MessageRole, SemanticMemoryCategory } from "../../src/generated/prisma/enums.js";
import { Transcript, type ConversationScope } from "../../src/transcript/transcript.js";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import { AutomaticSemanticMemoryService } from "../../src/extraction/extraction-service.js";
import { SemanticMemory } from "../../src/semantic-memory/semantic-memory.js";
import { InMemoryVectorIndex } from "../../src/memory-index/vector-index.js";
import { HashingEmbedder } from "../support/hashing-embedder.js";
import type { ExtractionInput, ExtractionMessage, SemanticFactCandidate } from "../../src/extraction/extractor.js";

const prisma = createPostgresClient();
const transcript = new Transcript(prisma);
const semanticMemory = new SemanticMemory(prisma, new InMemoryVectorIndex(new HashingEmbedder()));

interface TestOwner {
  tenantId: string;
  scope: ConversationScope;
  conversationId: string;
  sourceMessageId: string;
}

async function createOwner(): Promise<TestOwner> {
  const tenant = await prisma.tenant.create({ data: { name: "Automatic semantic memory test" } });
  const user = await prisma.user.create({ data: { tenantId: tenant.id, externalId: randomUUID() } });
  const session = await prisma.session.create({
    data: { tenantId: tenant.id, userId: user.id, externalId: randomUUID() },
  });
  const scope = { tenantId: tenant.id, userId: user.id, sessionId: session.id };
  const conversation = await transcript.createConversation(scope);
  const source = await transcript.appendMessage(scope, conversation.id, {
    role: MessageRole.user,
    content: "Use Redis directly for working memory.",
  });
  return { tenantId: tenant.id, scope, conversationId: conversation.id, sourceMessageId: source.id };
}

before(async () => { await prisma.$connect(); });
after(async () => { await prisma.$disconnect(); });

describe("AutomaticSemanticMemoryService", () => {
  it("automatically saves valid facts and skips vague confirmations and batch duplicates", async () => {
    const owner = await createOwner();
    const messages: ExtractionMessage[] = [
      { id: owner.sourceMessageId, role: "user", content: "Use Redis directly for working memory." },
    ];
    const fact: SemanticFactCandidate = {
      content: "The user wants to use Redis directly for working memory.",
      category: SemanticMemoryCategory.preferences_beliefs,
      kind: "fact",
      durability: 0.9,
      occurredAt: null,
      validUntil: new Date("2099-01-26T00:00:00Z"),
      sourceMessageId: owner.sourceMessageId,
    };
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [
        fact,
        {
          content: "The user agrees to use Redis for working memory.",
          category: SemanticMemoryCategory.preferences_beliefs,
          kind: "fact",
          durability: 0.9,
          occurredAt: null,
          sourceMessageId: owner.sourceMessageId,
        },
        { ...fact, content: "  THE USER WANTS TO USE REDIS DIRECTLY FOR WORKING MEMORY.  " },
      ] },
      semanticMemory,
    );

    try {
      const result = await service.extractAndSave(owner.scope, owner.conversationId, messages);

      assert.equal(result.extracted.length, 3);
      assert.equal(result.saved.length, 1);
      assert.equal(result.saved[0]?.content, fact.content);
      assert.equal(result.saved[0]?.sourceMessage.id, owner.sourceMessageId);
      assert.equal(result.saved[0]?.validUntil?.toISOString(), "2099-01-26T00:00:00.000Z");
      assert.deepEqual(result.skipped.map(({ reason }) => reason), [
        "confirmation_only",
        "duplicate_in_batch",
      ]);
      assert.equal(await prisma.semanticMemory.count({ where: { tenantId: owner.tenantId } }), 1);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("saves no facts when every candidate cites something other than the target user message", async () => {
    const owner = await createOwner();
    const messages: ExtractionMessage[] = [
      { id: "assistant-message", role: "assistant", content: "The user likes hiking." },
      { id: owner.sourceMessageId, role: "user", content: "Hello." },
    ];
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [{
        content: "The user likes hiking.",
        category: SemanticMemoryCategory.identity_personal_life,
        kind: "fact",
        durability: 0.9,
        occurredAt: null,
        sourceMessageId: "assistant-message",
      }] },
      semanticMemory,
    );

    try {
      const result = await service.extractAndSave(owner.scope, owner.conversationId, messages);

      assert.deepEqual(result.saved, []);
      assert.equal(result.skipped[0]?.reason, "unsupported_source");
      assert.equal(await prisma.semanticMemory.count({ where: { tenantId: owner.tenantId } }), 0);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("saves only durable facts and reports requests, events, tasks and low durability as skipped", async () => {
    const owner = await createOwner();
    const messages: ExtractionMessage[] = [
      { id: owner.sourceMessageId, role: "user", content: "Give me a fun fact today." },
    ];
    const candidate = (content: string, kind: SemanticFactCandidate["kind"], durability: number): SemanticFactCandidate => ({
      content,
      category: SemanticMemoryCategory.preferences_beliefs,
      kind,
      durability,
      occurredAt: null,
      sourceMessageId: owner.sourceMessageId,
    });
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [
        candidate("The user wants a fun fact today.", "request", 0.05),
        candidate("The user won a 15km marathon on 2026-11-24.", "event", 0.4),
        candidate("The user wants https://example.com remembered for the current task.", "task", 0.1),
        candidate("The user wants to eat pizza tonight.", "fact", 0.2),
        candidate("The user is vegetarian.", "fact", 0.95),
      ] },
      semanticMemory,
    );

    try {
      const result = await service.extractAndSave(owner.scope, owner.conversationId, messages);

      assert.deepEqual(result.saved.map(({ content }) => content), ["The user is vegetarian."]);
      assert.deepEqual(result.skipped.map(({ reason }) => reason), [
        "not_a_fact",
        "not_a_fact",
        "not_a_fact",
        "low_durability",
      ]);
      assert.equal(await prisma.semanticMemory.count({ where: { tenantId: owner.tenantId } }), 1);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("by default gives the extractor the newest user message as target, written now, with at most 4 earlier messages", async () => {
    const owner = await createOwner();
    const messages: ExtractionMessage[] = Array.from({ length: 6 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 === 0 ? "assistant" : "user",
      content: `Message ${index}`,
    }));
    messages.push({ id: owner.sourceMessageId, role: "user", content: "I'm vegetarian." });
    let received: ExtractionInput | undefined;
    const service = new AutomaticSemanticMemoryService(
      { extract: async (input) => { received = input; return []; } },
      semanticMemory,
      undefined,
      { now: () => new Date("2026-11-25T10:00:00Z") },
    );

    try {
      await service.extractAndSave(owner.scope, owner.conversationId, messages);

      assert.deepEqual(received?.targets, [{ id: owner.sourceMessageId, writtenAt: new Date("2026-11-25T10:00:00Z") }]);
      assert.deepEqual(
        received?.messages.map(({ id }) => id),
        ["message-2", "message-3", "message-4", "message-5", owner.sourceMessageId],
      );
      await assert.rejects(
        service.extractAndSave(owner.scope, owner.conversationId, messages.slice(0, -1).concat({
          id: "assistant-last", role: "assistant", content: "Done.",
        })),
        /must be a distinct user message/,
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("rejects missing, duplicate, unknown, or non-user targets before calling the extractor", async () => {
    let calls = 0;
    const service = new AutomaticSemanticMemoryService({ extract: async () => { calls += 1; return []; } }, semanticMemory);
    const messages: ExtractionMessage[] = [
      { id: "user-1", role: "user", content: "Which should I use?" },
      { id: "assistant-1", role: "assistant", content: "Redis." },
    ];
    const writtenAt = new Date("2026-11-25T10:00:00Z");
    const scope = { tenantId: "unused", userId: "unused" };

    for (const targets of [[], [{ id: "assistant-1", writtenAt }], [{ id: "missing", writtenAt }], [
      { id: "user-1", writtenAt }, { id: "user-1", writtenAt },
    ]]) {
      await assert.rejects(service.extractAndSave(scope, "conversation", messages, { targets }), /must be a distinct user message/);
    }
    await assert.rejects(service.extractAndSave(scope, "conversation", messages), /must be a distinct user message/);
    assert.equal(calls, 0);
  });

  it("rejects a durability threshold outside 0–1", () => {
    assert.throws(
      () => new AutomaticSemanticMemoryService({ extract: async () => [] }, semanticMemory, undefined, {
        durabilityThreshold: 1.5,
      }),
      /between 0 and 1/,
    );
  });
});
