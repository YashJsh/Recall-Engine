import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createClient } from "redis";
import { setTimeout as sleep } from "node:timers/promises";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import { Transcript } from "../../src/transcript/transcript.js";
import {
  connectRecallEngine,
  ConversationPromptPreparationError,
  ConversationTurnOrderError,
  MessageTimestampError,
  RecallEngineConnectionError,
  type RecallEpisodeComparator,
  type RecallSemanticFactComparator,
  type RecallSemanticFactExtractor,
  type RecallSemanticMemoryCategory,
} from "../../src/index.js";

const prisma = createPostgresClient();

async function countRecallEngineRedisConnections(): Promise<number> {
  const client = createClient({ url: process.env.REDIS_URL ?? "redis://127.0.0.1:6379" });
  await client.connect();
  try {
    const listing = String(await client.sendCommand(["CLIENT", "LIST"]));
    return listing.split("\n").filter((entry) => entry.includes("name=recall-engine")).length;
  } finally {
    await client.quit();
  }
}

async function countRecallEnginePostgresConnections(): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count
    FROM pg_stat_activity
    WHERE application_name = 'recall-engine'
  `;
  return Number(rows[0]?.count ?? 0);
}

before(async () => {
  await prisma.$connect();
});

after(async () => {
  await prisma.$disconnect();
});

type ScriptedCandidate = {
  content: string;
  category: RecallSemanticMemoryCategory;
  kind: "fact" | "event";
  occurredAt?: Date;
};

/**
 * Stands in for the model: returns the scripted candidates for each target message, citing it.
 * Each call records its non-target messages (context), its targets, and each target's date.
 */
function scriptedExtractor(script: Record<string, ScriptedCandidate[]>) {
  const calls: Array<{ context: string[]; targets: string[] }> = [];
  const currentDates: Date[] = [];
  const extractor: RecallSemanticFactExtractor = {
    async extract({ messages, targets }) {
      const targetIds = new Set(targets.map((target) => target.id));
      const targetMessages = messages.filter((message) => targetIds.has(message.id));
      calls.push({
        context: messages.filter((message) => !targetIds.has(message.id)).map((message) => message.content),
        targets: targetMessages.map((message) => message.content),
      });
      currentDates.push(...targets.map((target) => target.writtenAt));
      return targetMessages.flatMap((target) => (script[target.content] ?? []).map((candidate) => ({
        content: candidate.content,
        category: candidate.category,
        kind: candidate.kind,
        durability: 0.9,
        occurredAt: candidate.occurredAt ?? null,
        sourceMessageId: target.id,
      })));
    },
  };
  return { extractor, calls, currentDates };
}

describe("Recall Engine public API", () => {
  it("connects the memory stores and completes a host-owned conversation turn", async () => {
    const tenant = await prisma.tenant.create({ data: { name: "Recall Engine API test" } });
    const user = await prisma.user.create({ data: { tenantId: tenant.id, externalId: randomUUID() } });
    const session = await prisma.session.create({
      data: { tenantId: tenant.id, userId: user.id, externalId: randomUUID() },
    });
    const scope = { tenantId: tenant.id, userId: user.id, sessionId: session.id };
    const engine = await connectRecallEngine({
      contextInputTokenBudget: 10_000,
      workingMemoryTokenBudget: 10,
      workingMemorySessionTtlMs: 120,
    });

    try {
      const conversation = await engine.conversations.create(scope, "Public API test");
      const prepared = await engine.conversations.prepareTurn({
        scope,
        conversationId: conversation.id,
        systemPrompt: "Answer clearly.",
        userMessage: "I prefer Redis for working memory.",
      });

      const hostModelReply = prepared.prompt.messages.at(-1)?.content === "I prefer Redis for working memory."
        ? "Hello from the host model."
        : "Unexpected prompt contents.";
      const configuredLlmKey = process.env.RECALL_LLM_API_KEY;
      process.env.RECALL_LLM_API_KEY = "";
      let completed;
      try {
        completed = await engine.conversations.completeTurn({
          scope,
          preparedTurn: prepared,
          assistantContent: hostModelReply,
        });
      } finally {
        if (configuredLlmKey === undefined) delete process.env.RECALL_LLM_API_KEY;
        else process.env.RECALL_LLM_API_KEY = configuredLlmKey;
      }
      const messages = await engine.conversations.listMessages(scope, conversation.id);

      assert.equal(prepared.prompt.messages.at(-1)?.content, "I prefer Redis for working memory.");
      assert.equal(completed.assistantMessage.content, "Hello from the host model.");
      assert.equal(messages.length, 2);
      assert.equal(messages[0]?.role, "user");
      assert.equal(messages[1]?.role, "assistant");
      const fetched = await engine.conversations.getMessage(scope, conversation.id, completed.assistantMessage.id);
      assert.equal(fetched?.content, "Hello from the host model.");
      assert.equal(
        await engine.conversations.getMessage({ ...scope, userId: randomUUID() }, conversation.id, completed.assistantMessage.id),
        null,
      );
      assert.equal(completed.semanticMemory.status, "failed");
      if (completed.semanticMemory.status !== "failed") assert.fail("Expected extraction to report the missing key");
      assert.match(completed.semanticMemory.error, /RECALL_LLM_API_KEY must be set/);

      await engine.workingMemory.addItem(scope, {
        id: "low-priority",
        content: "Keep briefly.",
        tokenCount: 8,
        priority: 1,
      });
      const itemResult = await engine.workingMemory.addItem(scope, {
        id: "high-priority",
        content: "Keep this.",
        tokenCount: 5,
        priority: 2,
      });
      assert.deepEqual(itemResult.evicted, ["low-priority"]);
      assert.equal(await engine.workingMemory.getTokenUsage(scope), 5);
      await engine.workingMemory.clearSession(scope);

      const savedFact = await engine.semanticMemory.saveFact({
        scope: { tenantId: scope.tenantId, userId: scope.userId },
        content: "The user prefers Redis for working memory.",
        category: "preferences_beliefs",
        sourceConversationId: conversation.id,
        sourceMessageId: messages[0]!.id,
      });
      const retrieved = await engine.semanticMemory.retrieve(
        { tenantId: scope.tenantId, userId: scope.userId },
        "Which database should I use for working memory?",
      );
      const tracedFact = await engine.semanticMemory.getById(
        { tenantId: scope.tenantId, userId: scope.userId },
        savedFact.id,
      );
      const otherUserMatches = await engine.semanticMemory.retrieve(
        { tenantId: scope.tenantId, userId: randomUUID() },
        "Which database should I use for working memory?",
      );

      assert.equal(retrieved[0]?.semanticMemoryId, savedFact.id);
      assert.equal(tracedFact?.sourceConversationId, conversation.id);
      assert.equal(tracedFact?.sourceMessageId, messages[0]?.id);
      assert.deepEqual(otherUserMatches, []);

      assert.deepEqual(await engine.episodicMemory.list({ tenantId: scope.tenantId, userId: scope.userId }), []);

      const expiringScope = { ...scope, sessionId: randomUUID() };
      await engine.workingMemory.addItem(expiringScope, {
        id: "expires",
        content: "Temporary item",
        tokenCount: 1,
        priority: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 180));
      assert.deepEqual(await engine.workingMemory.getItems(expiringScope), []);
    } finally {
      await engine.close();
      await prisma.tenant.delete({ where: { id: tenant.id } });
    }
  });

  it("checks required storage services before returning an engine", async () => {
    // Other local processes (e.g. the demo app) may hold their own engine connections.
    const baselineRedis = await countRecallEngineRedisConnections();
    const baselinePostgres = await countRecallEnginePostgresConnections();
    await assert.rejects(
      connectRecallEngine({ databaseUrl: "postgresql://recall:bad@127.0.0.1:1/recall_engine" }),
      RecallEngineConnectionError,
    );
    assert.equal(await countRecallEngineRedisConnections(), baselineRedis);
    assert.equal(await countRecallEnginePostgresConnections(), baselinePostgres);

    await assert.rejects(
      connectRecallEngine({ redisUrl: "redis://127.0.0.1:1" }),
      RecallEngineConnectionError,
    );
    assert.equal(await countRecallEngineRedisConnections(), baselineRedis);
    assert.equal(await countRecallEnginePostgresConnections(), baselinePostgres);

    await assert.rejects(
      connectRecallEngine({ qdrantUrl: "http://127.0.0.1:1" }),
      RecallEngineConnectionError,
    );
    assert.equal(await countRecallEngineRedisConnections(), baselineRedis);
    assert.equal(await countRecallEnginePostgresConnections(), baselinePostgres);

    const recovered = await connectRecallEngine();
    assert.equal(await countRecallEngineRedisConnections(), baselineRedis + 1);
    assert.equal(await countRecallEnginePostgresConnections(), baselinePostgres + 1);
    await recovered.close();
    assert.equal(await countRecallEngineRedisConnections(), baselineRedis);
    assert.equal(await countRecallEnginePostgresConnections(), baselinePostgres);
  });

  it("resumes prompt preparation from its persisted user message without duplicating it", async () => {
    const tenant = await prisma.tenant.create({ data: { name: "Recall Engine recovery test" } });
    const user = await prisma.user.create({ data: { tenantId: tenant.id, externalId: randomUUID() } });
    const session = await prisma.session.create({
      data: { tenantId: tenant.id, userId: user.id, externalId: randomUUID() },
    });
    const scope = { tenantId: tenant.id, userId: user.id, sessionId: session.id };
    const conversationId = (await prisma.conversation.create({ data: scope })).id;
    const failedEngine = await connectRecallEngine({ contextInputTokenBudget: 1_500 });
    const longMessage = `I prefer Redis for working memory. ${"Extra context. ".repeat(1_600)}`;
    let preparationError: ConversationPromptPreparationError | undefined;

    try {
      await failedEngine.conversations.prepareTurn({
        scope,
        conversationId,
        systemPrompt: "Answer clearly.",
        userMessage: longMessage,
      });
    } catch (error) {
      if (error instanceof ConversationPromptPreparationError) preparationError = error;
      else throw error;
    } finally {
      await failedEngine.close();
    }

    assert.ok(preparationError);
    assert.ok(preparationError.persistedUserMessageId);
    const recoveryEngine = await connectRecallEngine({ contextInputTokenBudget: 12_000 });
    try {
      const resumed = await recoveryEngine.conversations.prepareTurn({
        scope,
        conversationId,
        systemPrompt: "Answer clearly.",
        userMessage: longMessage,
        resumeUserMessageId: preparationError.persistedUserMessageId,
      });
      const messages = await recoveryEngine.conversations.listMessages(scope, conversationId);

      assert.equal(resumed.userMessage.id, preparationError.persistedUserMessageId);
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.content, longMessage);

      await recoveryEngine.conversations.prepareTurn({
        scope,
        conversationId,
        systemPrompt: "Answer clearly.",
        userMessage: "A later turn arrived.",
      });
      await assert.rejects(
        recoveryEngine.conversations.prepareTurn({
          scope,
          conversationId,
          systemPrompt: "Answer clearly.",
          userMessage: longMessage,
          resumeUserMessageId: preparationError.persistedUserMessageId,
        }),
        ConversationTurnOrderError,
      );
    } finally {
      await recoveryEngine.close();
      await prisma.tenant.delete({ where: { id: tenant.id } });
    }
  });

  it("saves a cited event episode that list and retrieve return", async () => {
    const engine = await connectRecallEngine();
    const tenant = `episode-api-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({
        tenant, userExternalId: "alice", sessionExternalId: "s1",
      });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await engine.conversations.create(scope);
      const prepared = await engine.conversations.prepareTurn({
        scope,
        conversationId: conversation.id,
        systemPrompt: "Answer clearly.",
        userMessage: "I moved to Berlin last week.",
      });
      const input = {
        scope: userScope,
        content: "The user moved to Berlin.",
        occurredAt: new Date("2026-12-07T00:00:00Z"),
        sourceConversationId: conversation.id,
        sourceMessageId: prepared.userMessage.id,
      };

      const result = await engine.episodicMemory.saveEvent(input);
      const repeated = await engine.episodicMemory.saveEvent(input);

      assert.equal(result.status, "saved");
      const saved = result.episode;
      assert.equal(saved.content, "The user moved to Berlin.");
      assert.equal(saved.occurredAt?.toISOString(), "2026-12-07T00:00:00.000Z");
      assert.deepEqual(repeated, { status: "duplicate", existingEpisode: saved });
      assert.deepEqual((await engine.episodicMemory.list(userScope)).map((e) => e.id), [saved.id]);
      assert.equal(
        (await engine.episodicMemory.retrieve(userScope, "Where does the user live now?", { scoreThreshold: 0 }))[0]?.episodeId,
        saved.id,
      );
      await assert.rejects(engine.episodicMemory.saveEvent({
        ...input,
        scope: { ...userScope, userId: randomUUID() },
      }));
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("skips an event the user already has from another message, citing it, and still saves different or far-apart events", async () => {
    // Stands in for the model: the half marathon mentions are one event; anything else is different.
    const comparisons: Array<{ candidate: string; existing: string[] }> = [];
    const episodeComparator: RecallEpisodeComparator = {
      async compare(candidate, existingEpisodes) {
        comparisons.push({ candidate: candidate.content, existing: existingEpisodes.map((e) => e.content) });
        const match = existingEpisodes.find((e) => e.content.includes("half marathon"));
        return candidate.content.includes("half marathon") && match
          ? { action: "same", existingEpisodeId: match.id }
          : { action: "different", existingEpisodeId: null };
      },
    };
    const { extractor } = scriptedExtractor({
      "I ran my first half marathon yesterday!": [{
        content: "The user ran their first half marathon on 2026-11-01.", category: "identity_personal_life", kind: "event",
        occurredAt: new Date("2026-11-01T00:00:00Z"),
      }],
      "My legs are still sore from the half marathon I ran on Sunday.": [{
        content: "The user ran a half marathon on 2026-10-31 and still has sore legs.", category: "identity_personal_life", kind: "event",
        occurredAt: new Date("2026-10-31T00:00:00Z"),
      }],
      "I ran a full marathon yesterday.": [{
        content: "The user ran a full marathon on 2026-11-02.", category: "identity_personal_life", kind: "event",
        occurredAt: new Date("2026-11-02T00:00:00Z"),
      }],
    });
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor, episodeComparator });
    const tenant = `episode-dedupe-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const extractFrom = async (content: string) => {
        const conversation = await engine.conversations.create(scope);
        await engine.conversations.appendMessages(scope, conversation.id, [{ role: "user", content }]);
        const run = await engine.semanticMemory.processPendingExtractions(userScope);
        assert.deepEqual(run.failed, []);
        return { conversation, result: run.processed[0]!.result };
      };

      const first = await extractFrom("I ran my first half marathon yesterday!");
      const repeat = await extractFrom("My legs are still sore from the half marathon I ran on Sunday.");
      const full = await extractFrom("I ran a full marathon yesterday.");
      const marathon = first.result.savedEpisodes[0]!;
      // Directly saved: the same event long after is a separate occurrence, never compared.
      const later = await engine.episodicMemory.saveEvent({
        scope: userScope, content: "The user ran their first half marathon on 2026-11-01.",
        occurredAt: new Date("2027-05-01T00:00:00Z"), sourceConversationId: repeat.conversation.id,
        sourceMessageId: repeat.result.extracted[0]!.sourceMessageId,
      });

      assert.deepEqual(repeat.result.savedEpisodes, []);
      assert.deepEqual(
        repeat.result.skipped.map(({ reason, existingEpisodeId }) => ({ reason, existingEpisodeId })),
        [{ reason: "duplicate_episode", existingEpisodeId: marathon.id }],
      );
      assert.deepEqual(full.result.savedEpisodes.map((e) => e.content), ["The user ran a full marathon on 2026-11-02."]);
      assert.equal(later.status, "saved");
      assert.deepEqual(comparisons.map(({ candidate }) => candidate), [
        "The user ran a half marathon on 2026-10-31 and still has sore legs.",
        "The user ran a full marathon on 2026-11-02.",
      ]);
      assert.deepEqual(
        (await engine.episodicMemory.list(userScope)).map((e) => e.content).sort(),
        [
          "The user ran a full marathon on 2026-11-02.",
          "The user ran their first half marathon on 2026-11-01.",
          "The user ran their first half marathon on 2026-11-01.",
        ],
      );
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("never treats another user's matching episode as a duplicate", async () => {
    const comparisons: string[][] = [];
    const episodeComparator: RecallEpisodeComparator = {
      async compare(_candidate, existingEpisodes) {
        comparisons.push(existingEpisodes.map((e) => e.id));
        return { action: "same", existingEpisodeId: existingEpisodes[0]!.id };
      },
    };
    const engine = await connectRecallEngine({ episodeComparator });
    const tenant = `episode-dedupe-isolation-test-${randomUUID()}`;
    try {
      const saveFor = async (userExternalId: string) => {
        const scope = await engine.identities.ensureScope({ tenant, userExternalId, sessionExternalId: "s1" });
        const conversation = await engine.conversations.create(scope);
        const { appended } = await engine.conversations.appendMessages(scope, conversation.id, [
          { role: "user", content: "I passed my driving test today!" },
        ]);
        return engine.episodicMemory.saveEvent({
          scope: { tenantId: scope.tenantId, userId: scope.userId },
          content: "The user passed their driving test on 2026-10-11.",
          occurredAt: new Date("2026-10-11T00:00:00Z"),
          sourceConversationId: conversation.id,
          sourceMessageId: appended[0]!.id,
        });
      };

      assert.equal((await saveFor("alice")).status, "saved");
      assert.equal((await saveFor("bob")).status, "saved");
      assert.deepEqual(comparisons, []);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("lists only the scope's active profile and preference facts, newest first, up to limit", async () => {
    const engine = await connectRecallEngine();
    const tenant = `profile-api-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const otherScope = await engine.identities.ensureScope({ tenant, userExternalId: "bob", sessionExternalId: "s1" });
      const saveFacts = async (
        owner: typeof scope,
        facts: Array<{ content: string; category: RecallSemanticMemoryCategory; supersedesMemoryId?: string }>,
      ) => {
        const userScope = { tenantId: owner.tenantId, userId: owner.userId };
        const conversation = await engine.conversations.create(owner);
        const prepared = await engine.conversations.prepareTurn({
          scope: owner, conversationId: conversation.id, systemPrompt: "Answer clearly.", userMessage: "About me.",
        });
        const saved = [];
        for (const fact of facts) {
          saved.push(await engine.semanticMemory.saveFact({
            scope: userScope, ...fact, sourceConversationId: conversation.id, sourceMessageId: prepared.userMessage.id,
          }));
        }
        return saved;
      };
      const [oldCity] = await saveFacts(scope, [{ content: "The user lives in Paris.", category: "identity_personal_life" }]);
      await saveFacts(scope, [
        { content: "The user prefers short answers.", category: "preferences_beliefs" },
        { content: "The project uses Postgres.", category: "projects_instructions" },
        { content: "The user lives in Berlin.", category: "identity_personal_life", supersedesMemoryId: oldCity!.id },
      ]);
      await saveFacts(otherScope, [{ content: "Bob likes tea.", category: "preferences_beliefs" }]);
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };

      const profile = await engine.semanticMemory.listProfile(userScope);
      const limited = await engine.semanticMemory.listProfile(userScope, { limit: 1 });

      assert.deepEqual(profile.map((fact) => fact.content), ["The user lives in Berlin.", "The project uses Postgres.", "The user prefers short answers."]);
      assert.deepEqual(profile.map((fact) => fact.category), ["identity_personal_life", "projects_instructions", "preferences_beliefs"]);
      assert.deepEqual(limited.map((fact) => fact.content), ["The user lives in Berlin."]);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("appends messages in order without a model call, skipping ones already in the conversation", async () => {
    const engine = await connectRecallEngine();
    const tenant = `append-api-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const conversation = await engine.conversations.create(scope);
      const firstTurn = [
        { role: "user" as const, content: "Can you help me plan a trip to Japan?" },
        { role: "assistant" as const, content: "Sure. When are you going?" },
      ];
      const secondTurn = [...firstTurn, { role: "user" as const, content: "In April, for two weeks." }];

      const first = await engine.conversations.appendMessages(scope, conversation.id, firstTurn);
      const second = await engine.conversations.appendMessages(scope, conversation.id, secondTurn);
      const repeated = await engine.conversations.appendMessages(scope, conversation.id, secondTurn);

      assert.deepEqual(first.appended.map((m) => [m.sequenceNo, m.role, m.content]), [
        [1, "user", "Can you help me plan a trip to Japan?"],
        [2, "assistant", "Sure. When are you going?"],
      ]);
      assert.deepEqual(first.skipped, []);
      assert.deepEqual(second.appended.map((m) => [m.sequenceNo, m.content]), [[3, "In April, for two weeks."]]);
      assert.deepEqual(second.skipped.map((m) => m.index), [0, 1]);
      assert.deepEqual(repeated.appended, []);
      assert.deepEqual(repeated.skipped.map((m) => [m.index, m.role, m.content]), secondTurn.map((m, i) => [i, m.role, m.content]));
      const saved = await engine.conversations.listMessages(scope, conversation.id);
      assert.deepEqual(saved.map((m) => m.id), [...first.appended, ...second.appended].map((m) => m.id));
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("skips only messages already in the same conversation", async () => {
    const engine = await connectRecallEngine();
    const tenant = `append-dedupe-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const first = await engine.conversations.create(scope);
      const second = await engine.conversations.create(scope);
      const messages = [{ role: "user" as const, content: "Thanks, that's all for now." }];

      await engine.conversations.appendMessages(scope, first.id, messages);
      const inOther = await engine.conversations.appendMessages(scope, second.id, messages);

      assert.deepEqual(inOther.appended.map((m) => [m.conversationId, m.content]), [[second.id, "Thanks, that's all for now."]]);
      assert.deepEqual(inOther.skipped, []);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("dates a replayed message's episode from its historical createdAt", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    // Stands in for the model: resolves "yesterday" against the day the target was written.
    const extractor: RecallSemanticFactExtractor = {
      async extract({ messages, targets }) {
        return targets.flatMap(({ id, writtenAt }) => {
          const content = messages.find((message) => message.id === id)?.content ?? "";
          if (!content.includes("promoted yesterday")) return [];
          const day = new Date(writtenAt.toISOString().slice(0, 10));
          return [{
            content: "The user got promoted.", category: "identity_personal_life" as const, kind: "event" as const,
            durability: 0.9, occurredAt: new Date(day.getTime() - DAY_MS), sourceMessageId: id,
          }];
        });
      },
    };
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor });
    const tenant = `historical-created-at-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await engine.conversations.create(scope);
      const writtenAt = new Date("2026-03-10T15:30:00Z");

      const { appended } = await engine.conversations.saveTurnAndRecall(scope, conversation.id, [
        { role: "user", content: "I got promoted yesterday!", createdAt: writtenAt },
      ]);
      const run = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.equal(appended[0]?.createdAt.toISOString(), writtenAt.toISOString());
      assert.deepEqual(run.failed, []);
      const episodes = await engine.episodicMemory.list(userScope);
      assert.deepEqual(
        episodes.map((e) => [e.content, e.occurredAt?.toISOString()]),
        [["The user got promoted.", "2026-03-09T00:00:00.000Z"]],
      );
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("saves messages without createdAt as now", async () => {
    const engine = await connectRecallEngine();
    const tenant = `default-created-at-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const conversation = await engine.conversations.create(scope);
      const before = Date.now();

      const { appended } = await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "Hello there." },
      ]);

      const savedAt = appended[0]!.createdAt.getTime();
      assert.ok(Math.abs(savedAt - before) < 60_000, `expected about now, got ${appended[0]!.createdAt.toISOString()}`);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("rejects out-of-order or future createdAt and saves nothing", async () => {
    const engine = await connectRecallEngine();
    const tenant = `invalid-created-at-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const conversation = await engine.conversations.create(scope);
      await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "First, on March 10.", createdAt: new Date("2026-03-10T10:00:00Z") },
      ]);

      // Earlier than the conversation's latest message.
      await assert.rejects(
        engine.conversations.appendMessages(scope, conversation.id, [
          { role: "user", content: "Back on March 9.", createdAt: new Date("2026-03-09T10:00:00Z") },
        ]),
        MessageTimestampError,
      );
      // Out of order within one call: the valid first message is not saved either.
      await assert.rejects(
        engine.conversations.saveTurnAndRecall(scope, conversation.id, [
          { role: "user", content: "On March 12.", createdAt: new Date("2026-03-12T10:00:00Z") },
          { role: "user", content: "On March 11.", createdAt: new Date("2026-03-11T10:00:00Z") },
        ]),
        MessageTimestampError,
      );
      // In the future.
      await assert.rejects(
        engine.conversations.appendMessages(scope, conversation.id, [
          { role: "user", content: "From tomorrow.", createdAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
        ]),
        /createdAt is in the future/,
      );

      const saved = await engine.conversations.listMessages(scope, conversation.id);
      assert.deepEqual(saved.map((m) => m.content), ["First, on March 10."]);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("syncs a turn and returns memories relevant to the newest user message", async () => {
    const engine = await connectRecallEngine();
    const tenant = `sync-turn-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const earlier = await engine.conversations.create(scope);
      const prepared = await engine.conversations.prepareTurn({
        scope, conversationId: earlier.id, systemPrompt: "Answer clearly.",
        userMessage: "I'm vegetarian, and I adopted a dog named Modi in March.",
      });
      const source = { sourceConversationId: earlier.id, sourceMessageId: prepared.userMessage.id };
      await engine.semanticMemory.saveFact({ scope: userScope, content: "The user is vegetarian.", category: "preferences_beliefs", ...source });
      await engine.episodicMemory.saveEvent({
        scope: userScope, content: "The user adopted a dog named Modi.", occurredAt: new Date("2026-03-10T00:00:00Z"), ...source,
      });
      const conversation = await engine.conversations.create(scope);

      const food = await engine.conversations.saveTurnAndRecall(scope, conversation.id, [
        { role: "user", content: "Tell me about my dog." },
        { role: "assistant", content: "Happy to. What would you like to know?" },
        { role: "user", content: "Suggest a vegetarian dinner recipe for tonight." },
      ]);
      const dog = await engine.conversations.saveTurnAndRecall(scope, conversation.id, [
        { role: "user", content: "When did I adopt my dog Modi?" },
      ]);

      assert.equal(food.appended.length, 3);
      assert.deepEqual(food.skipped, []);
      assert.deepEqual(food.semanticMemories.map((m) => m.content), ["The user is vegetarian."]);
      assert.deepEqual(dog.episodes.map((e) => e.content), ["The user adopted a dog named Modi."]);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("extracts pending synced user messages into cited facts and episodes, once", async () => {
    const { extractor, calls, currentDates } = scriptedExtractor({
      "I'm learning Rust these days.": [{ content: "The user is learning Rust.", category: "identity_personal_life", kind: "fact" }],
      "I ran a half marathon on 2026-12-01.": [{
        content: "The user ran a half marathon.", category: "identity_personal_life", kind: "event",
        occurredAt: new Date("2026-12-01T00:00:00Z"),
      }],
    });
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor });
    const tenant = `pending-extraction-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await engine.conversations.create(scope);
      const { appended } = await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "I'm learning Rust these days." },
        { role: "assistant", content: "Nice. How is it going?" },
        { role: "user", content: "I ran a half marathon on 2026-12-01." },
      ]);
      const [rustMessage, , marathonMessage] = appended;

      const first = await engine.semanticMemory.processPendingExtractions(userScope);
      const second = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(first.processed.map((p) => p.messageIds), [[rustMessage?.id, marathonMessage?.id]]);
      assert.deepEqual(first.failed, []);
      // One model call for both pending messages; the assistant reply between them is context.
      assert.deepEqual(calls, [{
        context: ["Nice. How is it going?"],
        targets: ["I'm learning Rust these days.", "I ran a half marathon on 2026-12-01."],
      }]);
      const [fact] = await engine.semanticMemory.retrieve(userScope, "learning Rust");
      assert.equal(fact?.content, "The user is learning Rust.");
      assert.equal(fact?.sourceMessageId, rustMessage?.id);
      const episodes = await engine.episodicMemory.list(userScope);
      assert.deepEqual(episodes.map((e) => [e.content, e.sourceMessageId]), [["The user ran a half marathon.", marathonMessage?.id]]);
      assert.deepEqual(second, { processed: [], failed: [] });
      assert.equal(calls.length, 1);
      // Relative dates resolve against when the message was saved, not when it is processed.
      assert.deepEqual(currentDates, [rustMessage?.createdAt, marathonMessage?.createdAt]);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("processes only the scope user's pending messages, comparing facts as the turn flow does", async () => {
    const { extractor } = scriptedExtractor({
      "I moved from Go to Rust for my side projects.": [
        { content: "The user writes side projects in Rust.", category: "identity_personal_life", kind: "fact" },
      ],
      "As I said, I'm vegetarian.": [{ content: "The user is vegetarian.", category: "preferences_beliefs", kind: "fact" }],
      "I live in Pune.": [{ content: "The user lives in Pune.", category: "identity_personal_life", kind: "fact" }],
    });
    // Rust updates the Go fact; vegetarian repeats the saved one.
    const comparator: RecallSemanticFactComparator = {
      async compare(candidate, existingFacts) {
        const match = (text: string) => existingFacts.find((fact) => fact.content === text);
        const go = match("The user writes side projects in Go.");
        if (candidate.content.includes("Rust") && go) return { action: "update", existingMemoryId: go.id };
        const vegetarian = match("The user is vegetarian.");
        if (candidate.content === "The user is vegetarian." && vegetarian) {
          return { action: "same", existingMemoryId: vegetarian.id };
        }
        return { action: "new", existingMemoryId: null };
      },
    };
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor, semanticFactComparator: comparator });
    const tenant = `pending-isolation-test-${randomUUID()}`;
    try {
      const alice = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const bob = await engine.identities.ensureScope({ tenant, userExternalId: "bob", sessionExternalId: "s1" });
      const aliceUser = { tenantId: alice.tenantId, userId: alice.userId };
      const bobUser = { tenantId: bob.tenantId, userId: bob.userId };
      const earlier = await engine.conversations.create(alice);
      const prepared = await engine.conversations.prepareTurn({
        scope: alice, conversationId: earlier.id, systemPrompt: "Answer clearly.",
        userMessage: "I write side projects in Go, and I'm vegetarian.",
      });
      const source = { sourceConversationId: earlier.id, sourceMessageId: prepared.userMessage.id };
      const go = await engine.semanticMemory.saveFact({
        scope: aliceUser, content: "The user writes side projects in Go.", category: "identity_personal_life", ...source,
      });
      await engine.semanticMemory.saveFact({ scope: aliceUser, content: "The user is vegetarian.", category: "preferences_beliefs", ...source });
      const aliceConversation = await engine.conversations.create(alice);
      const bobConversation = await engine.conversations.create(bob);
      await engine.conversations.appendMessages(alice, aliceConversation.id, [
        { role: "user", content: "I moved from Go to Rust for my side projects." },
        { role: "user", content: "As I said, I'm vegetarian." },
      ]);
      const bobMessages = await engine.conversations.appendMessages(bob, bobConversation.id, [
        { role: "user", content: "I live in Pune." },
      ]);

      const aliceRun = await engine.semanticMemory.processPendingExtractions(aliceUser);
      const bobRun = await engine.semanticMemory.processPendingExtractions(bobUser);

      assert.deepEqual(aliceRun.processed.map((p) => p.result.saved.map((fact) => fact.content)), [
        ["The user writes side projects in Rust."],
      ]);
      assert.deepEqual(aliceRun.processed[0]?.result.supersededMemoryIds, [go.id]);
      assert.deepEqual(aliceRun.processed[0]?.result.skipped.map((s) => s.reason), ["same_as_existing"]);
      assert.equal((await engine.semanticMemory.getById(aliceUser, go.id))?.status, "superseded");
      assert.deepEqual(bobRun.processed.map((p) => p.messageIds), [bobMessages.appended.map((m) => m.id)]);
      const aliceFacts = await engine.semanticMemory.retrieve(aliceUser, "The user lives in Pune.", { limit: 20 });
      assert.ok(!aliceFacts.some((fact) => fact.content.includes("Pune")), "Bob's fact must not be Alice's");
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("extracts each pending message once when two runs for the same user overlap", async () => {
    const { extractor, calls } = scriptedExtractor({});
    // Two engines stand in for two MCP processes sharing one user's memory.
    const first = await connectRecallEngine({ semanticFactExtractor: extractor });
    const second = await connectRecallEngine({ semanticFactExtractor: extractor });
    const tenant = `pending-overlap-test-${randomUUID()}`;
    try {
      const scope = await first.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await first.conversations.create(scope);
      await first.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "I'm learning Rust." },
        { role: "user", content: "I live in Pune." },
        { role: "user", content: "I prefer tea over coffee." },
      ]);

      const runs = await Promise.all([
        first.semanticMemory.processPendingExtractions(userScope),
        second.semanticMemory.processPendingExtractions(userScope),
      ]);

      assert.deepEqual(calls.flatMap((call) => call.targets).sort(), ["I live in Pune.", "I prefer tea over coffee.", "I'm learning Rust."]);
      assert.equal(runs.flatMap((run) => run.processed.flatMap((p) => p.messageIds)).length, 3);
    } finally {
      await first.close();
      await second.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("cites each saved memory to its own message in the batch and skips candidates citing other messages", async () => {
    let outsideId = "";
    const extractor: RecallSemanticFactExtractor = {
      async extract({ messages, targets }) {
        const byContent = (text: string) => messages.find((m) => m.content === text)?.id ?? "";
        assert.deepEqual(targets.map((t) => t.id), [byContent("I'm vegetarian."), byContent("I adopted a dog named Modi on 2026-12-02.")]);
        return [
          { content: "The user is vegetarian.", category: "preferences_beliefs", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: byContent("I'm vegetarian.") },
          {
            content: "The user adopted a dog named Modi.", category: "identity_personal_life", kind: "event", durability: 0.8,
            occurredAt: new Date("2026-12-02T00:00:00Z"), sourceMessageId: byContent("I adopted a dog named Modi on 2026-12-02."),
          },
          // Cites a message already extracted by the turn flow: outside this batch.
          { content: "The user lives in Pune.", category: "identity_personal_life", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: outsideId },
          { content: "The user likes tea.", category: "preferences_beliefs", kind: "fact", durability: 0.9, occurredAt: null, sourceMessageId: "made-up-id" },
        ];
      },
    };
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor });
    const tenant = `pending-batch-cite-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await engine.conversations.create(scope);
      const { appended } = await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "I live in Pune." },
        { role: "assistant", content: "Noted." },
      ]);
      outsideId = appended[0]?.id ?? "";
      await prisma.conversationMessage.update({ where: { id: outsideId }, data: { pendingExtraction: false } });
      const batch = await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: "I'm vegetarian." },
        { role: "assistant", content: "Good to know." },
        { role: "user", content: "I adopted a dog named Modi on 2026-12-02." },
      ]);
      const [vegetarianMessage, , dogMessage] = batch.appended;

      const run = await engine.semanticMemory.processPendingExtractions(userScope);

      const result = run.processed[0]?.result;
      assert.deepEqual(result?.saved.map((f) => [f.content, f.sourceMessageId]), [["The user is vegetarian.", vegetarianMessage?.id]]);
      assert.deepEqual(result?.savedEpisodes.map((e) => [e.content, e.sourceMessageId]), [["The user adopted a dog named Modi.", dogMessage?.id]]);
      assert.deepEqual(result?.skipped.map((s) => [s.candidate.content, s.reason]), [
        ["The user lives in Pune.", "unsupported_source"],
        ["The user likes tea.", "unsupported_source"],
      ]);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  it("processes more pending messages than the batch cap across several model calls", async () => {
    const { extractor, calls } = scriptedExtractor({});
    const engine = await connectRecallEngine({ semanticFactExtractor: extractor });
    const tenant = `pending-batch-cap-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };
      const conversation = await engine.conversations.create(scope);
      await engine.conversations.appendMessages(
        scope,
        conversation.id,
        Array.from({ length: 25 }, (_, index) => ({ role: "user" as const, content: `Pending message ${index + 1}` })),
      );

      const run = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(calls.map((call) => call.targets.length), [10, 10, 5]);
      // The second batch gets the 4 transcript messages just before it as context.
      assert.deepEqual(calls[1]?.context, ["Pending message 7", "Pending message 8", "Pending message 9", "Pending message 10"]);
      assert.deepEqual(run.processed.map((p) => p.messageIds.length), [10, 10, 5]);
      assert.deepEqual(run.failed, []);
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  });

  /** A fresh user and conversation on an engine with a scripted extractor; `run` cleans up after itself. */
  async function withPendingUser(
    options: Parameters<typeof connectRecallEngine>[0],
    run: (context: {
      engine: Awaited<ReturnType<typeof connectRecallEngine>>;
      scope: { tenantId: string; userId: string; sessionId: string };
      userScope: { tenantId: string; userId: string };
      conversationId: string;
    }) => Promise<void>,
  ) {
    const engine = await connectRecallEngine(options);
    const tenant = `extraction-retry-test-${randomUUID()}`;
    try {
      const scope = await engine.identities.ensureScope({ tenant, userExternalId: "alice", sessionExternalId: "s1" });
      const conversation = await engine.conversations.create(scope);
      await run({
        engine, scope, userScope: { tenantId: scope.tenantId, userId: scope.userId }, conversationId: conversation.id,
      });
    } finally {
      await engine.close();
      await prisma.tenant.deleteMany({ where: { externalId: tenant } });
    }
  }

  const extractionState = (id: string) => prisma.conversationMessage.findUniqueOrThrow({
    where: { id },
    select: { pendingExtraction: true, extractionClaimedUntil: true, extractionAttempts: true, nextExtractionAt: true },
  });
  /** Moves the message's next try to now, as if its wait had passed. */
  const makeDue = (ids: string[]) => prisma.conversationMessage.updateMany({
    where: { id: { in: ids } }, data: { nextExtractionAt: new Date(Date.now() - 1000) },
  });

  it("reports a failed batch once, leaves it alone until due, then retries its messages one at a time", async () => {
    const calls: string[][] = [];
    const extractor: RecallSemanticFactExtractor = {
      async extract({ messages, targets }) {
        const contents = targets.map(({ id }) => messages.find((m) => m.id === id)!.content);
        calls.push(contents);
        if (contents.includes("Bad message.")) throw new Error("LLM unavailable");
        return [];
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [
        { role: "user", content: "Bad message." },
        { role: "user", content: "I live in Pune." },
      ]);
      const [bad, good] = appended.map((m) => m.id) as [string, string];

      const before = Date.now();
      const failedRun = await engine.semanticMemory.processPendingExtractions(userScope);
      const tooEarly = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(failedRun, {
        processed: [],
        failed: [{ messageIds: [bad, good], conversationId, error: "LLM unavailable" }],
      });
      assert.deepEqual(tooEarly, { processed: [], failed: [] });
      const waiting = await extractionState(bad);
      assert.equal(waiting.pendingExtraction, true);
      assert.equal(waiting.extractionClaimedUntil, null);
      const wait = waiting.nextExtractionAt!.getTime() - before;
      assert.ok(wait >= 60_000 && wait < 90_000, `first retry should wait about 1 min, waits ${wait} ms`);

      await makeDue([bad, good]);
      const retry = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(calls, [["Bad message.", "I live in Pune."], ["Bad message."], ["I live in Pune."]]);
      assert.deepEqual(retry.processed.map((p) => p.messageIds), [[good]]);
      assert.deepEqual(retry.failed.map((f) => f.messageIds), [[bad]]);
      assert.equal((await extractionState(good)).pendingExtraction, false);
    });
  });

  it("retries only the message whose memory failed to save, and finishes the rest of the batch", async () => {
    const { extractor, calls } = scriptedExtractor({
      "I live in Pune.": [{ content: "The user lives in Pune.", category: "identity_personal_life", kind: "fact" }],
      "Yes, Pune city.": [{ content: "The user lives in Pune city.", category: "identity_personal_life", kind: "fact" }],
      "I'm vegetarian.": [{ content: "The user is vegetarian.", category: "preferences_beliefs", kind: "fact" }],
    });
    let failing = true;
    const comparator: RecallSemanticFactComparator = {
      async compare(candidate) {
        if (failing && candidate.content.includes("Pune city")) throw new Error("Comparison unavailable");
        return { action: "new", existingMemoryId: null };
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor, semanticFactComparator: comparator }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [
        { role: "user", content: "I live in Pune." },
        { role: "user", content: "Yes, Pune city." },
        { role: "user", content: "I'm vegetarian." },
        { role: "user", content: "Thanks!" },
      ]);
      const [pune, city, vegetarian, thanks] = appended.map((m) => m.id) as [string, string, string, string];

      const first = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(first.processed.map((p) => p.messageIds), [[pune, vegetarian, thanks]]);
      assert.deepEqual(first.processed[0]?.result.saved.map((f) => f.content), ["The user lives in Pune.", "The user is vegetarian."]);
      assert.deepEqual(first.failed, [{ messageIds: [city], conversationId, error: "Comparison unavailable" }]);
      assert.deepEqual(
        await Promise.all([pune, city, vegetarian, thanks].map(async (id) => (await extractionState(id)).pendingExtraction)),
        [false, true, false, false],
      );

      failing = false;
      await makeDue([city]);
      const { appended: later } = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "One more thing." }]);
      const second = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(calls.slice(1).map((call) => call.targets), [["Yes, Pune city."], ["One more thing."]]);
      assert.deepEqual(second.processed.map((p) => p.messageIds), [[city], [later[0]!.id]]);
      assert.deepEqual(second.failed, []);
    });
  });

  it("waits 1, 2, 4 and 8 minutes between tries, then gives up", async () => {
    let calls = 0;
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        calls += 1;
        throw new Error("LLM unavailable");
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "I live in Pune." }]);
      const id = appended[0]!.id;
      const waits: Array<number | null> = [];
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const before = Date.now();
        await engine.semanticMemory.processPendingExtractions(userScope);
        const { nextExtractionAt } = await extractionState(id);
        waits.push(nextExtractionAt && Math.floor((nextExtractionAt.getTime() - before) / 60_000));
        await makeDue([id]);
      }
      const afterLimit = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(waits, [1, 2, 4, 8, null]);
      assert.deepEqual(afterLimit, { processed: [], failed: [] });
      assert.equal(calls, 5);
      const { pendingExtraction, extractionAttempts } = await extractionState(id);
      assert.deepEqual({ pendingExtraction, extractionAttempts }, { pendingExtraction: true, extractionAttempts: 5 });
    });
  });

  it("counts a try whose process died, so a message that crashes it also hits the limit", async () => {
    const { extractor, calls } = scriptedExtractor({});
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [
        { role: "user", content: "Died once." },
        { role: "user", content: "Died every time." },
      ]);
      const [once, always] = appended.map((m) => m.id) as [string, string];
      // What a dead process leaves behind: a claim that has run out, with its try already counted.
      const expired = new Date(Date.now() - 1000);
      await prisma.conversationMessage.update({ where: { id: once }, data: { extractionClaimedUntil: expired, extractionAttempts: 1 } });
      await prisma.conversationMessage.update({ where: { id: always }, data: { extractionClaimedUntil: expired, extractionAttempts: 5 } });

      await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(calls.map((call) => call.targets), [["Died once."]]);
      assert.equal((await extractionState(once)).extractionAttempts, 2);
    });
  });

  it("retries a message whose extraction failed in completeTurn", async () => {
    let failing = true;
    const { extractor: scripted } = scriptedExtractor({
      "I live in Pune.": [{ content: "The user lives in Pune.", category: "identity_personal_life", kind: "fact" }],
    });
    const extractor: RecallSemanticFactExtractor = {
      async extract(input) {
        if (failing) throw new Error("LLM unavailable");
        return scripted.extract(input);
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const preparedTurn = await engine.conversations.prepareTurn({
        scope, conversationId, systemPrompt: "Answer clearly.", userMessage: "I live in Pune.",
      });
      const id = preparedTurn.userMessage.id;
      assert.equal((await extractionState(id)).pendingExtraction, false, "not pending while the reply is being written");

      const completed = await engine.conversations.completeTurn({ scope, preparedTurn, assistantContent: "Nice city." });
      const tooEarly = await engine.semanticMemory.processPendingExtractions(userScope);
      failing = false;
      await makeDue([id]);
      const retry = await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual(completed.semanticMemory, { status: "failed", error: "LLM unavailable" });
      assert.deepEqual(tooEarly, { processed: [], failed: [] });
      assert.deepEqual(retry.processed.map((p) => p.result.saved.map((f) => [f.content, f.sourceMessageId])), [
        [["The user lives in Pune.", id]],
      ]);
      assert.equal((await extractionState(id)).pendingExtraction, false);
    });
  });

  it("extracts a turn once when a pending run overlaps completeTurn", async () => {
    let calls = 0;
    let overlapping: unknown;
    let runPending!: () => Promise<unknown>;
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        calls += 1;
        if (calls === 1) overlapping = await runPending();
        return [];
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      runPending = () => engine.semanticMemory.processPendingExtractions(userScope);
      const preparedTurn = await engine.conversations.prepareTurn({
        scope, conversationId, systemPrompt: "Answer clearly.", userMessage: "I live in Pune.",
      });

      const completed = await engine.conversations.completeTurn({ scope, preparedTurn, assistantContent: "Nice city." });
      const after = await runPending();

      assert.equal(completed.semanticMemory.status, "success");
      assert.deepEqual(overlapping, { processed: [], failed: [] });
      assert.deepEqual(after, { processed: [], failed: [] });
      assert.equal(calls, 1);
    });
  });

  it("doesn't free a claim another run took over after this run's claim ran out", async () => {
    let id = "";
    const theirClaim = new Date(Date.now() + 60_000);
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        await prisma.conversationMessage.update({ where: { id }, data: { extractionClaimedUntil: theirClaim } });
        throw new Error("Too slow");
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "I live in Pune." }]);
      id = appended[0]!.id;

      await engine.semanticMemory.processPendingExtractions(userScope);

      assert.deepEqual((await extractionState(id)).extractionClaimedUntil, theirClaim);
    });
  });

  it("uses the configured retry waits", async () => {
    let calls = 0;
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        calls += 1;
        throw new Error("LLM unavailable");
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor, extractionRetryDelaysMs: [0] }, async ({ engine, scope, userScope, conversationId }) => {
      await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "I live in Pune." }]);
      for (let run = 0; run < 3; run += 1) await engine.semanticMemory.processPendingExtractions(userScope);
      assert.equal(calls, 2, "one wait means one retry");
    });
  });

  // Every worker here is limited to its test user: one without a scope would extract the pending
  // messages of real users in the same database.
  async function untilExtracted(ids: string[]): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (await prisma.conversationMessage.count({ where: { id: { in: ids }, pendingExtraction: true } }) > 0) {
      assert.ok(Date.now() < deadline, "timed out waiting for extraction");
      await sleep(10);
    }
  }

  it("extracts nothing in the background until the worker is started, then picks up new messages itself", async () => {
    const { extractor, calls } = scriptedExtractor({
      "I'm vegetarian.": [{ content: "The user is vegetarian.", category: "preferences_beliefs", kind: "fact" }],
    });
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const first = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "I'm vegetarian." }]);
      await sleep(200);
      assert.equal(calls.length, 0);

      const worker = engine.startExtractionWorker({ scope: userScope, pollMs: 20, log: () => undefined });
      await untilExtracted(first.appended.map((m) => m.id));
      const second = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "Thanks." }]);
      await untilExtracted(second.appended.map((m) => m.id));
      assert.equal(await worker.stop(), true);

      assert.deepEqual(calls.map((call) => call.targets), [["I'm vegetarian."], ["Thanks."]]);
      assert.deepEqual((await engine.semanticMemory.listProfile(userScope)).map((f) => f.content), ["The user is vegetarian."]);
    });
  });

  it("retries a failed extraction from a later poll once it is due", async () => {
    const triedAt: number[] = [];
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        triedAt.push(Date.now());
        if (triedAt.length === 1) throw new Error("LLM unavailable");
        return [];
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor, extractionRetryDelaysMs: [300] }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content: "I live in Pune." }]);
      const logs: string[] = [];
      const worker = engine.startExtractionWorker({ scope: userScope, pollMs: 20, log: (message) => logs.push(message) });
      await untilExtracted([appended[0]!.id]);
      await worker.stop();

      assert.equal(triedAt.length, 2);
      assert.ok(triedAt[1]! - triedAt[0]! >= 300, "polls before the wait is over leave it alone");
      assert.match(logs[0]!, /extraction failed for 1 message of user .*, left pending: LLM unavailable/);
    });
  });

  it("limits a worker with a scope to that user, and lists every user with due messages without one", async () => {
    const { extractor, calls } = scriptedExtractor({});
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: scope.tenantId } });
      const bob = await engine.identities.ensureScope({ tenant: tenant.externalId!, userExternalId: "bob", sessionExternalId: "s1" });
      const bobConversation = await engine.conversations.create(bob);
      const alices = await engine.conversations.appendMessages(scope, conversationId, [
        { role: "user", content: "I'm Alice." }, { role: "user", content: "I live in Pune." },
      ]);
      const bobs = await engine.conversations.appendMessages(bob, bobConversation.id, [{ role: "user", content: "I'm Bob." }]);
      const transcript = new Transcript(prisma);
      const dueUsers = async () => (await transcript.listUsersDueForExtraction())
        .filter((user) => user.tenantId === scope.tenantId).map((user) => user.userId).sort();
      assert.deepEqual(await dueUsers(), [scope.userId, bob.userId].sort());

      const worker = engine.startExtractionWorker({ scope: userScope, pollMs: 20, log: () => undefined });
      await untilExtracted(alices.appended.map((m) => m.id));
      await sleep(100);
      await worker.stop();

      assert.deepEqual(calls.map((call) => call.targets), [["I'm Alice.", "I live in Pune."]]);
      assert.deepEqual(await dueUsers(), [bob.userId]);
      await prisma.conversationMessage.update({
        where: { id: bobs.appended[0]!.id }, data: { nextExtractionAt: new Date(Date.now() + 60_000) },
      });
      assert.deepEqual(await dueUsers(), [], "waiting for its retry, so not due");
    });
  });

  it("extracts each message once when two workers run together", async () => {
    const { extractor, calls } = scriptedExtractor({});
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const second = await connectRecallEngine({ semanticFactExtractor: extractor });
      try {
        const options = { scope: userScope, pollMs: 1, log: () => undefined };
        const workers = [engine.startExtractionWorker(options), second.startExtractionWorker(options)];
        const contents = Array.from({ length: 15 }, (_, i) => `Message ${i + 1}.`);
        const ids: string[] = [];
        for (const content of contents) {
          const { appended } = await engine.conversations.appendMessages(scope, conversationId, [{ role: "user", content }]);
          ids.push(appended[0]!.id);
        }
        await untilExtracted(ids);
        await Promise.all(workers.map((worker) => worker.stop()));
        assert.deepEqual(calls.flatMap((call) => call.targets).sort(), contents.sort());
      } finally {
        await second.close();
      }
    });
  });

  it("finishes the current batch when the engine closes and leaves the rest pending", async () => {
    let started!: () => void;
    const firstCall = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const extractor: RecallSemanticFactExtractor = {
      async extract() {
        calls += 1;
        started();
        await sleep(100);
        return [];
      },
    };
    await withPendingUser({ semanticFactExtractor: extractor }, async ({ engine, scope, userScope, conversationId }) => {
      const { appended } = await engine.conversations.appendMessages(scope, conversationId,
        Array.from({ length: 12 }, (_, i) => ({ role: "user" as const, content: `Message ${i + 1}.` })));
      engine.startExtractionWorker({ scope: userScope, pollMs: 1, log: () => undefined });
      await firstCall;
      await engine.close();

      assert.equal(calls, 1);
      const states = await Promise.all(appended.map((m) => extractionState(m.id)));
      assert.deepEqual(states.map((s) => s.pendingExtraction), [...Array(10).fill(false), true, true]);
      assert.deepEqual(states.slice(10).map((s) => s.extractionAttempts), [0, 0], "never claimed, so due right away next time");
      assert.throws(() => engine.startExtractionWorker({ scope: userScope }), /engine is closed/);
    });
  });
});
