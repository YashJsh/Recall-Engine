import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { MessageRole } from "../../src/generated/prisma/enums.js";
import {
  Transcript,
  type ConversationScope,
} from "../../src/transcript/transcript.js";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import {
  ContextBudgetExceededError,
  PromptHistory,
  type ContextTokenCounter,
} from "../../src/transcript/prompt-history.js";

const prisma = createPostgresClient();
const memory = new Transcript(prisma);

interface TestOwner {
  scope: ConversationScope;
  tenantId: string;
}

async function createOwner(): Promise<TestOwner> {
  const tenant = await prisma.tenant.create({ data: { name: "Episodic memory test" } });
  const user = await prisma.user.create({
    data: { tenantId: tenant.id, externalId: randomUUID() },
  });
  const session = await prisma.session.create({
    data: { tenantId: tenant.id, userId: user.id, externalId: randomUUID() },
  });
  return {
    tenantId: tenant.id,
    scope: { tenantId: tenant.id, userId: user.id, sessionId: session.id },
  };
}

before(async () => {
  await prisma.$connect();
});

after(async () => {
  await prisma.$disconnect();
});

describe("Transcript", () => {
  it("persists exact messages in sequence, paginates, and isolates their owner", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope, "Planning");
      const contents = ["first exact message", "second exact message", "third exact message"];
      await Promise.all(contents.map((content) => memory.appendMessage(
        owner.scope,
        conversation.id,
        { role: MessageRole.user, content },
      )));

      const firstPage = await memory.listMessages(owner.scope, conversation.id, { limit: 2 });
      const secondPage = await memory.listMessages(owner.scope, conversation.id, {
        afterSequenceNo: 2,
        limit: 2,
      });
      const otherUserScope = { ...owner.scope, userId: randomUUID() };

      assert.deepEqual(firstPage.map(({ sequenceNo }) => sequenceNo), [1, 2]);
      assert.deepEqual(secondPage.map(({ sequenceNo }) => sequenceNo), [3]);
      assert.deepEqual(
        [...firstPage, ...secondPage].map(({ content }) => content).sort(),
        [...contents].sort(),
      );
      assert.deepEqual(await memory.listMessages(otherUserScope, conversation.id), []);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("lists the owner's conversations by latest activity with preview and visible count", async () => {
    const owner = await createOwner();
    try {
      const older = await memory.createConversation(owner.scope, "Older");
      const empty = await memory.createConversation(owner.scope, "Empty");
      const newer = await memory.createConversation(owner.scope, "Newer");
      await memory.appendMessage(owner.scope, older.id, { role: MessageRole.system, content: "hidden" });
      await memory.appendMessage(owner.scope, older.id, { role: MessageRole.user, content: "First older question" });
      await memory.appendMessage(owner.scope, older.id, { role: MessageRole.assistant, content: "Older answer" });
      await memory.appendMessage(owner.scope, newer.id, { role: MessageRole.user, content: "Newer question" });
      await memory.createConversation({ ...owner.scope, sessionId: randomUUID() }).catch(() => undefined);

      const listed = await memory.listConversations(owner.scope);

      assert.deepEqual(listed.map(({ id }) => id), [newer.id, older.id, empty.id]);
      const olderOverview = listed.find(({ id }) => id === older.id);
      assert.equal(olderOverview?.title, "Older");
      assert.equal(olderOverview?.preview, "First older question");
      assert.equal(olderOverview?.messageCount, 2);
      assert.ok(olderOverview?.lastMessageAt instanceof Date);
      const emptyOverview = listed.find(({ id }) => id === empty.id);
      assert.equal(emptyOverview?.preview, null);
      assert.equal(emptyOverview?.messageCount, 0);
      assert.equal(emptyOverview?.lastMessageAt, null);
      assert.deepEqual(await memory.listConversations({ ...owner.scope, userId: randomUUID() }), []);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("looks up a message only within its conversation and owner scope", async () => {
    const owner = await createOwner();
    try {
      const firstConversation = await memory.createConversation(owner.scope);
      const otherConversation = await memory.createConversation(owner.scope);
      const message = await memory.appendMessage(owner.scope, firstConversation.id, {
        role: MessageRole.user,
        content: "Scoped lookup sample.",
      });

      assert.equal(
        (await memory.getMessageById(owner.scope, firstConversation.id, message.id))?.id,
        message.id,
      );
      assert.equal(await memory.getMessageById(owner.scope, otherConversation.id, message.id), null);
      assert.equal(
        await memory.getMessageById({ ...owner.scope, userId: randomUUID() }, firstConversation.id, message.id),
        null,
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  describe("PromptHistory", () => {
    /** Each message costs its word count plus 4. */
    const wordCounter: ContextTokenCounter = {
      count: (messages) => messages.reduce(
        (total, { content }) => total + content.split(/\s+/).filter(Boolean).length + 4,
        0,
      ),
    };

    async function withMessages(
      contents: string[],
      run: (scope: ConversationScope, conversationId: string) => Promise<void>,
    ) {
      const owner = await createOwner();
      try {
        const { id } = await memory.createConversation(owner.scope);
        await prisma.conversationMessage.createMany({
          data: contents.map((content, index) => ({
            tenantId: owner.tenantId,
            conversationId: id,
            sequenceNo: index + 1,
            role: MessageRole.user,
            content,
          })),
        });
        await run(owner.scope, id);
      } finally {
        await prisma.tenant.delete({ where: { id: owner.tenantId } });
      }
    }

    const build = (inputTokenBudget: number, scope: ConversationScope, conversationId: string) =>
      new PromptHistory(memory, { inputTokenBudget }, wordCounter).build(scope, conversationId, "Help.");

    it("sends every message when they exactly fit the budget", async () => {
      await withMessages(["one", "two", "three"], async (scope, id) => {
        const prompt = await build(20, scope, id);
        assert.deepEqual(prompt.messages.map(({ content }) => content), ["Help.", "one", "two", "three"]);
        assert.equal(prompt.tokenCount, 20);
      });
    });

    it("leaves out the oldest messages when over the budget, keeping order and the transcript", async () => {
      await withMessages(["one", "two", "three", "four"], async (scope, id) => {
        const prompt = await build(19, scope, id);
        assert.deepEqual(prompt.messages.map(({ content }) => content), ["Help.", "three", "four"]);
        assert.equal(prompt.tokenCount, 15);
        assert.equal((await memory.listMessages(scope, id)).length, 4);
      });
    });

    it("stops at the first message that doesn't fit, even if an older one would", async () => {
      await withMessages(["tiny", "a much longer message ".repeat(10), "newest"], async (scope, id) => {
        const prompt = await build(30, scope, id);
        assert.deepEqual(prompt.messages.map(({ content }) => content), ["Help.", "newest"]);
      });
    });

    it("reads long chats across pages, and only the caller's messages", async () => {
      const contents = Array.from({ length: 450 }, (_, index) => `message${index + 1}`);
      await withMessages(contents, async (scope, id) => {
        const all = await build(5 * 451, scope, id);
        assert.deepEqual(all.messages.slice(1).map(({ content }) => content), contents);
        const newest = await build(5 * 301, scope, id);
        assert.deepEqual(newest.messages.slice(1).map(({ content }) => content), contents.slice(-300));
        const stranger = await build(100, { ...scope, userId: randomUUID() }, id);
        assert.equal(stranger.messages.length, 1);
      });
    });

    it("fails clearly when even the newest message cannot fit", async () => {
      await withMessages(["detail ".repeat(100)], async (scope, id) => {
        await assert.rejects(build(40, scope, id), ContextBudgetExceededError);
        assert.equal((await memory.listMessages(scope, id)).length, 1);
      });
    });
  });
});
