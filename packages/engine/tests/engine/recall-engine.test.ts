import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createClient } from "redis";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import {
  connectRecallEngine,
  ConversationPromptPreparationError,
  ConversationTurnOrderError,
  RecallEngineConnectionError,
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
      const configuredGroqKey = process.env.GROQ_API_KEY;
      process.env.GROQ_API_KEY = "";
      let completed;
      try {
        completed = await engine.conversations.completeTurn({
          scope,
          preparedTurn: prepared,
          assistantContent: hostModelReply,
        });
      } finally {
        if (configuredGroqKey === undefined) delete process.env.GROQ_API_KEY;
        else process.env.GROQ_API_KEY = configuredGroqKey;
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
      assert.match(completed.semanticMemory.error, /GROQ_API_KEY must be set/);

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
        category: "preference",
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

      const saved = await engine.episodicMemory.saveEvent(input);
      const repeated = await engine.episodicMemory.saveEvent(input);

      assert.equal(saved?.content, "The user moved to Berlin.");
      assert.equal(saved?.occurredAt?.toISOString(), "2026-12-07T00:00:00.000Z");
      assert.equal(repeated, null);
      assert.deepEqual((await engine.episodicMemory.list(userScope)).map((e) => e.id), [saved?.id]);
      assert.equal(
        (await engine.episodicMemory.retrieve(userScope, "Where does the user live now?", { scoreThreshold: 0 }))[0]?.episodeId,
        saved?.id,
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
      const [oldCity] = await saveFacts(scope, [{ content: "The user lives in Paris.", category: "profile" }]);
      await saveFacts(scope, [
        { content: "The user prefers short answers.", category: "preference" },
        { content: "The project uses Postgres.", category: "project_fact" },
        { content: "The user lives in Berlin.", category: "profile", supersedesMemoryId: oldCity!.id },
      ]);
      await saveFacts(otherScope, [{ content: "Bob likes tea.", category: "preference" }]);
      const userScope = { tenantId: scope.tenantId, userId: scope.userId };

      const profile = await engine.semanticMemory.listProfile(userScope);
      const limited = await engine.semanticMemory.listProfile(userScope, { limit: 1 });

      assert.deepEqual(profile.map((fact) => fact.content), ["The user lives in Berlin.", "The user prefers short answers."]);
      assert.deepEqual(profile.map((fact) => fact.category), ["profile", "preference"]);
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
      await engine.semanticMemory.saveFact({ scope: userScope, content: "The user is vegetarian.", category: "preference", ...source });
      await engine.episodicMemory.saveEvent({
        scope: userScope, content: "The user adopted a dog named Modi.", occurredAt: new Date("2026-03-10T00:00:00Z"), ...source,
      });
      const conversation = await engine.conversations.create(scope);

      const food = await engine.conversations.syncTurn(scope, conversation.id, [
        { role: "user", content: "Tell me about my dog." },
        { role: "assistant", content: "Happy to. What would you like to know?" },
        { role: "user", content: "Suggest a vegetarian dinner recipe for tonight." },
      ]);
      const dog = await engine.conversations.syncTurn(scope, conversation.id, [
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
});
