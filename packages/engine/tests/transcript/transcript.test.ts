import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { MessageRole } from "../../src/generated/prisma/enums.js";
import {
  Transcript,
  SummaryCheckpointError,
  type ConversationScope,
} from "../../src/transcript/transcript.js";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import {
  ContextBudgetExceededError,
  ConversationContextCompactor,
  type ContextTokenCounter,
} from "../../src/transcript/compaction.js";
import {
  ConversationSummaryService,
  SummaryInputTooLargeError,
  type SummaryGenerationInput,
  type SummaryGenerator,
} from "../../src/transcript/summary-service.js";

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

  it("stores versioned summaries with message checkpoints and rejects stale checkpoints", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope);
      await memory.appendMessage(owner.scope, conversation.id, {
        role: MessageRole.user,
        content: "I prefer concise updates.",
      });
      await memory.appendMessage(owner.scope, conversation.id, {
        role: MessageRole.assistant,
        content: "I will keep updates concise.",
      });

      const first = await memory.saveSummary(owner.scope, conversation.id, {
        summaryText: "The user prefers concise updates.",
        throughSequenceNo: 1,
      });
      const second = await memory.saveSummary(owner.scope, conversation.id, {
        summaryText: "The user prefers concise updates; the assistant agreed.",
        throughSequenceNo: 2,
      });

      assert.equal(first.version, 1);
      assert.equal(second.version, 2);
      assert.equal(second.throughSequenceNo, 2);
      assert.equal((await memory.getLatestSummary(owner.scope, conversation.id))?.id, second.id);
      assert.equal(
        await memory.getLatestSummary({ ...owner.scope, userId: randomUUID() }, conversation.id),
        null,
      );
      assert.deepEqual(
        (await memory.listSummaryVersions(owner.scope, conversation.id)).map(({ version }) => version),
        [1, 2],
      );
      await assert.rejects(
        memory.saveSummary(owner.scope, conversation.id, {
          summaryText: "Out of date summary.",
          throughSequenceNo: 1,
        }),
        SummaryCheckpointError,
      );
      await assert.rejects(
        memory.saveSummary(owner.scope, conversation.id, {
          summaryText: "A summary of messages that do not exist.",
          throughSequenceNo: 3,
        }),
        SummaryCheckpointError,
      );
      assert.equal((await memory.getLatestSummary(owner.scope, conversation.id))?.id, second.id);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("summarizes only new messages and carries the previous summary forward", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope);
      const generatedInputs: SummaryGenerationInput[] = [];
      const generator: SummaryGenerator = {
        async generate(input) {
          generatedInputs.push(input);
          return `summary-${generatedInputs.length}`;
        },
      };
      const summaries = new ConversationSummaryService(memory, generator);

      for (const content of ["message 1", "message 2"]) {
        await memory.appendMessage(owner.scope, conversation.id, {
          role: MessageRole.user,
          content,
        });
      }
      const first = await summaries.summarizeThrough(owner.scope, conversation.id, 2);

      for (const content of ["message 3", "message 4"]) {
        await memory.appendMessage(owner.scope, conversation.id, {
          role: MessageRole.assistant,
          content,
        });
      }
      const second = await summaries.summarizeThrough(owner.scope, conversation.id, 4);

      assert.equal(first.summaryText, "summary-1");
      assert.equal(second.summaryText, "summary-2");
      assert.equal(second.version, 2);
      assert.deepEqual(generatedInputs[0].messages.map(({ sequenceNo }) => sequenceNo), [1, 2]);
      assert.deepEqual(generatedInputs[1].messages.map(({ sequenceNo }) => sequenceNo), [3, 4]);
      assert.equal(generatedInputs[1].previousSummary, "summary-1");
      await assert.rejects(
        summaries.summarizeThrough(owner.scope, conversation.id, 5),
        SummaryCheckpointError,
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("does not call the generator when the selected message range is too large", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope);
      await memory.appendMessage(owner.scope, conversation.id, {
        role: MessageRole.user,
        content: "message 1",
      });
      await memory.appendMessage(owner.scope, conversation.id, {
        role: MessageRole.user,
        content: "message 2",
      });
      let generatorCalled = false;
      const generator: SummaryGenerator = {
        async generate() {
          generatorCalled = true;
          return "should not be called";
        },
      };
      const summaries = new ConversationSummaryService(memory, generator, {
        maxMessagesPerSummary: 1,
      });

      await assert.rejects(
        summaries.summarizeThrough(owner.scope, conversation.id, 2),
        SummaryInputTooLargeError,
      );
      assert.equal(generatorCalled, false);
      assert.equal(await memory.getLatestSummary(owner.scope, conversation.id), null);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("compacts older messages and keeps the newest message in the bounded prompt", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope);
      const generatedInputs: SummaryGenerationInput[] = [];
      const generator: SummaryGenerator = {
        async generate(input) {
          generatedInputs.push(input);
          return "The user discussed project goals and chose concise updates.";
        },
      };
      const summaries = new ConversationSummaryService(memory, generator);
      const tokenCounter: ContextTokenCounter = {
        count(messages) {
          return messages.reduce(
            (total, message) => total + message.content.split(/\s+/).filter(Boolean).length + 4,
            0,
          );
        },
      };
      const compactor = new ConversationContextCompactor(memory, summaries, {
        inputTokenBudget: 90,
        triggerRatio: 0.8,
        targetRatio: 0.7,
        summaryTokenReserve: 5,
      }, tokenCounter);

      for (let index = 1; index <= 8; index += 1) {
        await memory.appendMessage(owner.scope, conversation.id, {
          role: MessageRole.user,
          content: `Historic message ${index} includes details about project goals and decisions`,
        });
      }

      const context = await compactor.build(
        owner.scope,
        conversation.id,
        "Help the user with the project.",
      );
      const storedMessages = await memory.listMessages(owner.scope, conversation.id, { limit: 20 });

      assert.equal(context.compactionPerformed, true);
      assert.equal(context.targetReached, true);
      assert.ok(context.tokenCount <= 90);
      assert.equal(context.summaryThroughSequenceNo, 7);
      assert.deepEqual(generatedInputs[0].messages.map(({ sequenceNo }) => sequenceNo), [1, 2, 3, 4, 5, 6, 7]);
      assert.equal(context.messages.at(-1)?.content, "Historic message 8 includes details about project goals and decisions");
      assert.equal(context.messages[0].content.includes("The user discussed project goals"), true);
      assert.equal(storedMessages.length, 8);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("leaves messages untouched and fails safely when even the newest message cannot fit", async () => {
    const owner = await createOwner();
    try {
      const conversation = await memory.createConversation(owner.scope);
      const oversizedContent = Array.from({ length: 100 }, (_, index) => `detail${index}`).join(" ");
      await memory.appendMessage(owner.scope, conversation.id, {
        role: MessageRole.user,
        content: oversizedContent,
      });
      let generatorCalled = false;
      const generator: SummaryGenerator = {
        async generate() {
          generatorCalled = true;
          return "should not run";
        },
      };
      const summaries = new ConversationSummaryService(memory, generator);
      const tokenCounter: ContextTokenCounter = {
        count(messages) {
          return messages.reduce(
            (total, message) => total + message.content.split(/\s+/).filter(Boolean).length + 4,
            0,
          );
        },
      };
      const compactor = new ConversationContextCompactor(memory, summaries, {
        inputTokenBudget: 40,
        triggerRatio: 0.8,
        targetRatio: 0.6,
        summaryTokenReserve: 5,
      }, tokenCounter);

      await assert.rejects(
        compactor.build(owner.scope, conversation.id, "Do the task."),
        ContextBudgetExceededError,
      );
      assert.equal(generatorCalled, false);
      assert.equal((await memory.listMessages(owner.scope, conversation.id)).length, 1);
      assert.equal(await memory.getLatestSummary(owner.scope, conversation.id), null);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });
});
