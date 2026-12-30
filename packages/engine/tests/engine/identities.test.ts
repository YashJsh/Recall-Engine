import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import { connectRecallEngine, type RecallEngine } from "../../src/index.js";

// Used only to delete the tenants these tests create.
const prisma = createPostgresClient();
const createdTenantExternalIds: string[] = [];
let engine: RecallEngine;

function newTenantExternalId(): string {
  const externalId = `ensure-scope-test-${randomUUID()}`;
  createdTenantExternalIds.push(externalId);
  return externalId;
}

before(async () => {
  await prisma.$connect();
  engine = await connectRecallEngine();
});

after(async () => {
  await engine?.close();
  await prisma.tenant.deleteMany({ where: { externalId: { in: createdTenantExternalIds } } });
  await prisma.$disconnect();
});

describe("Ensure scope", () => {
  it("returns the same memory scope for the same external IDs", async () => {
    const input = {
      tenant: newTenantExternalId(),
      userExternalId: "user-a",
      sessionExternalId: "session-a",
    };

    const first = await engine.identities.ensureScope(input);
    const second = await engine.identities.ensureScope(input);

    assert.match(first.tenantId, /^[0-9a-f-]{36}$/);
    assert.match(first.userId, /^[0-9a-f-]{36}$/);
    assert.match(first.sessionId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(second, first);
  });

  it("returns one memory scope to concurrent calls with the same external IDs", async () => {
    const input = {
      tenant: newTenantExternalId(),
      userExternalId: "user-a",
      sessionExternalId: "session-a",
    };

    const scopes = await Promise.all(
      Array.from({ length: 10 }, () => engine.identities.ensureScope(input)),
    );
    const later = await engine.identities.ensureScope(input);

    for (const scope of scopes) assert.deepEqual(scope, later);
  });

  it("gives different users different IDs, within a tenant and across tenants", async () => {
    const tenantA = newTenantExternalId();
    const tenantB = newTenantExternalId();

    const alice = await engine.identities.ensureScope({
      tenant: tenantA, userExternalId: "alice", sessionExternalId: "s1",
    });
    const bob = await engine.identities.ensureScope({
      tenant: tenantA, userExternalId: "bob", sessionExternalId: "s1",
    });
    const aliceElsewhere = await engine.identities.ensureScope({
      tenant: tenantB, userExternalId: "alice", sessionExternalId: "s1",
    });

    assert.equal(bob.tenantId, alice.tenantId);
    assert.notEqual(bob.userId, alice.userId);
    assert.notEqual(aliceElsewhere.tenantId, alice.tenantId);
    assert.notEqual(aliceElsewhere.userId, alice.userId);
  });

  it("gives a user one ID across sessions and each session its own ID", async () => {
    const tenant = newTenantExternalId();

    const first = await engine.identities.ensureScope({
      tenant, userExternalId: "alice", sessionExternalId: "morning",
    });
    const second = await engine.identities.ensureScope({
      tenant, userExternalId: "alice", sessionExternalId: "evening",
    });

    assert.equal(second.userId, first.userId);
    assert.notEqual(second.sessionId, first.sessionId);
  });

  it("returns a scope that works with conversation, semantic, and episodic memory", async () => {
    const input = { tenant: newTenantExternalId(), userExternalId: "alice", sessionExternalId: "s1" };
    const scope = await engine.identities.ensureScope(input);
    const userScope = { tenantId: scope.tenantId, userId: scope.userId };

    const conversation = await engine.conversations.create(scope, "Ensure scope test");
    const prepared = await engine.conversations.prepareTurn({
      scope,
      conversationId: conversation.id,
      systemPrompt: "Answer clearly.",
      userMessage: "I prefer green tea in the morning.",
    });
    const fact = await engine.semanticMemory.saveFact({
      scope: userScope,
      content: "The user prefers green tea in the morning.",
      category: "preferences_beliefs",
      sourceConversationId: conversation.id,
      sourceMessageId: prepared.userMessage.id,
    });

    assert.deepEqual(
      (await engine.conversations.listMessages(scope, conversation.id)).map((m) => m.content),
      ["I prefer green tea in the morning."],
    );
    assert.equal((await engine.semanticMemory.getById(userScope, fact.id))?.content, fact.content);
    assert.deepEqual(await engine.episodicMemory.list(userScope), []);

    const sameScope = await engine.identities.ensureScope(input);
    assert.equal((await engine.conversations.list(sameScope))[0]?.id, conversation.id);
  });

  it("rejects empty external IDs", async () => {
    await assert.rejects(
      engine.identities.ensureScope({ tenant: " ", userExternalId: "alice", sessionExternalId: "s1" }),
      /tenant must be a non-empty string/,
    );
    await assert.rejects(
      engine.identities.ensureScope({ tenant: "t", userExternalId: "", sessionExternalId: "s1" }),
      /userExternalId must be a non-empty string/,
    );
    await assert.rejects(
      engine.identities.ensureScope({ tenant: "t", userExternalId: "alice", sessionExternalId: "" }),
      /sessionExternalId must be a non-empty string/,
    );
  });
});
