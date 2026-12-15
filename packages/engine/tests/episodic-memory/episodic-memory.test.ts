import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { MessageRole, SemanticMemoryCategory } from "../../src/generated/prisma/enums.js";
import { ConversationPromptBuilder } from "../../src/turn/prompt-builder.js";
import { ConversationContextCompactor } from "../../src/transcript/compaction.js";
import {
  EpisodicMemory,
  EpisodeSourceError,
  formatEpisodePromptContext,
  MemoryIndexError,
} from "../../src/episodic-memory/episodic-memory.js";
import { Transcript, type ConversationScope } from "../../src/transcript/transcript.js";
import { createPostgresClient } from "../../src/infrastructure/postgres-client.js";
import type { SemanticFactCandidate } from "../../src/extraction/extractor.js";
import { AutomaticSemanticMemoryService } from "../../src/extraction/extraction-service.js";
import { SemanticMemory } from "../../src/semantic-memory/semantic-memory.js";
import { ConversationSummaryService } from "../../src/transcript/summary-service.js";
import { InMemoryVectorIndex, type VectorIndex, type VectorPayload, type VectorPoint } from "../../src/memory-index/vector-index.js";
import { HashingEmbedder } from "../support/hashing-embedder.js";

const prisma = createPostgresClient();
const transcript = new Transcript(prisma);
const embedder = new HashingEmbedder();

/** Index whose writes fail while `failing` is set, standing in for a Qdrant outage. */
class FlakyIndex implements VectorIndex {
  failing = false;
  constructor(readonly inner: VectorIndex) {}
  checkConnection() { return this.inner.checkConnection(); }
  async upsert(point: VectorPoint) {
    if (this.failing) throw new Error("index unavailable");
    return this.inner.upsert(point);
  }
  async setPayload(id: string, payload: VectorPayload) { return this.inner.setPayload(id, payload); }
  query(text: string, filter: VectorPayload, limit: number) { return this.inner.query(text, filter, limit); }
}

interface Owner { tenantId: string; scope: ConversationScope }

async function createOwner(): Promise<Owner> {
  const tenant = await prisma.tenant.create({ data: { name: "Episodic memory test" } });
  const user = await prisma.user.create({ data: { tenantId: tenant.id, externalId: randomUUID() } });
  const session = await prisma.session.create({ data: { tenantId: tenant.id, userId: user.id, externalId: randomUUID() } });
  return { tenantId: tenant.id, scope: { tenantId: tenant.id, userId: user.id, sessionId: session.id } };
}

async function conversationWith(scope: ConversationScope, contents: string[]) {
  const conversation = await transcript.createConversation(scope);
  const messages = [];
  for (const [index, content] of contents.entries()) {
    messages.push(await transcript.appendMessage(scope, conversation.id, {
      role: index % 2 === 0 ? MessageRole.user : MessageRole.assistant,
      content,
    }));
  }
  return { conversation, messages };
}

function services() {
  const episodes = new EpisodicMemory(prisma, new InMemoryVectorIndex(embedder));
  const facts = new SemanticMemory(prisma, new InMemoryVectorIndex(embedder));
  return { episodes, facts };
}

function eventFrom(conversationId: string, sourceMessageId: string, content: string, occurredAt: Date | null = null) {
  return { content, occurredAt, sourceConversationId: conversationId, sourceMessageId };
}

const userScope = (scope: ConversationScope) => ({ tenantId: scope.tenantId, userId: scope.userId });

before(async () => { await prisma.$connect(); });
after(async () => { await prisma.$disconnect(); });

describe("Event episodes from automatic extraction", () => {
  it("saves durable events as dated episodes, skips trivial and duplicate ones, and still saves facts", async () => {
    const owner = await createOwner();
    const { episodes, facts } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["I won a marathon yesterday and I'm vegetarian."]);
    const source = messages[0]!;
    const candidate = (content: string, kind: SemanticFactCandidate["kind"], durability: number, occurredAt: Date | null = null): SemanticFactCandidate => ({
      content, category: SemanticMemoryCategory.profile, kind, durability, occurredAt, sourceMessageId: source.id,
    });
    const marathonDate = new Date("2026-11-24T00:00:00Z");
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [
        candidate("The user won first prize in a 15km marathon on 2026-11-24.", "event", 0.4, marathonDate),
        candidate("The user had coffee this morning.", "event", 0.05),
        candidate("The user is vegetarian.", "fact", 0.95),
      ] },
      facts,
      undefined,
      { episodes },
    );

    try {
      const first = await service.extractAndSave(userScope(owner.scope), conversation.id, [
        { id: source.id, role: "user", content: source.content },
      ]);
      const second = await service.extractAndSave(userScope(owner.scope), conversation.id, [
        { id: source.id, role: "user", content: source.content },
      ]);

      assert.equal(first.savedEpisodes.length, 1);
      assert.equal(first.savedEpisodes[0]?.occurredAt?.toISOString(), marathonDate.toISOString());
      assert.equal(first.savedEpisodes[0]?.sourceMessageId, source.id);
      assert.deepEqual(first.saved.map(({ content }) => content), ["The user is vegetarian."]);
      assert.deepEqual(first.skipped.map(({ reason }) => reason), ["low_durability"]);
      assert.deepEqual(second.savedEpisodes, []);
      assert.deepEqual(second.skipped.map(({ reason }) => reason), ["duplicate_episode", "low_durability"]);
      assert.equal((await episodes.retrieve(userScope(owner.scope), "marathon")).length, 1);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("saves the same event again when the user mentions it in a later turn of the same conversation", async () => {
    const owner = await createOwner();
    const { episodes, facts } = services();
    const { conversation, messages } = await conversationWith(owner.scope, [
      "I won a marathon yesterday.", "Congratulations!", "Did I tell you I won a marathon?",
    ]);
    let target = messages[0]!;
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [{
        content: "The user won a marathon.", category: SemanticMemoryCategory.profile,
        kind: "event", durability: 0.6, occurredAt: null, sourceMessageId: target.id,
      }] },
      facts,
      undefined,
      { episodes },
    );
    try {
      const first = await service.extractAndSave(userScope(owner.scope), conversation.id, [
        { id: target.id, role: "user", content: target.content },
      ]);
      target = messages[2]!;
      const second = await service.extractAndSave(userScope(owner.scope), conversation.id, [
        { id: target.id, role: "user", content: target.content },
      ]);

      assert.equal(first.savedEpisodes.length, 1);
      assert.equal(second.savedEpisodes.length, 1);
      assert.equal(second.savedEpisodes[0]?.sourceMessageId, messages[2]!.id);
      assert.deepEqual(second.skipped, []);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("skips events as not_a_fact when no episode writer is configured", async () => {
    const owner = await createOwner();
    const { conversation, messages } = await conversationWith(owner.scope, ["I won a marathon yesterday."]);
    const service = new AutomaticSemanticMemoryService(
      { extract: async () => [{
        content: "The user won a marathon.", category: SemanticMemoryCategory.profile,
        kind: "event", durability: 0.9, occurredAt: null, sourceMessageId: messages[0]!.id,
      }] },
      services().facts,
    );
    try {
      const result = await service.extractAndSave(userScope(owner.scope), conversation.id, [
        { id: messages[0]!.id, role: "user", content: messages[0]!.content },
      ]);
      assert.deepEqual(result.skipped.map(({ reason }) => reason), ["not_a_fact"]);
      assert.deepEqual(result.savedEpisodes, []);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });
});

describe("Episodes in prompt building", () => {
  it("adds retrieved episodes with dates to the prompt, separately from facts, and never across users", async () => {
    const owner = await createOwner();
    const stranger = await createOwner();
    const { episodes } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["We fixed the AWS deploy on Friday."]);
    const strangerChat = await conversationWith(stranger.scope, ["I fixed my deploy too."]);
    const fixedOn = new Date("2026-11-20T00:00:00Z");
    try {
      await episodes.saveEvent(userScope(owner.scope), {
        content: "The user fixed the AWS deploy on 2026-11-20.",
        occurredAt: fixedOn,
        sourceConversationId: conversation.id,
        sourceMessageId: messages[0]!.id,
      });
      await episodes.saveEvent(userScope(stranger.scope), {
        content: "The stranger fixed a deploy.",
        occurredAt: null,
        sourceConversationId: strangerChat.conversation.id,
        sourceMessageId: strangerChat.messages[0]!.id,
      });
      const current = await transcript.createConversation(owner.scope);
      await transcript.appendMessage(owner.scope, current.id, { role: MessageRole.user, content: "When did we fix the deploy?" });
      const builder = new ConversationPromptBuilder(
        new ConversationContextCompactor(
          transcript,
          new ConversationSummaryService(transcript, { async generate() { throw new Error("no summaries"); } }),
          { inputTokenBudget: 10_000 },
        ),
        { async retrieve() { return []; } },
        {},
        episodes,
        { limit: 3, scoreThreshold: 0.3 },
      );

      const built = await builder.build(owner.scope, current.id, "System.", "When did we fix the deploy?");
      const date = "2026-11-20";

      assert.equal(built.episodes.length, 1);
      assert.equal(built.episodes[0]?.sourceConversationId, conversation.id);
      assert.match(built.messages[0]?.content ?? "", /episodic memory/i);
      assert.match(built.messages[0]?.content ?? "", new RegExp(`"date": "${date}"`));
      assert.deepEqual(await episodes.retrieve(userScope(owner.scope), "deploy", { scoreThreshold: 0.95 }), []);
      const ownList = await episodes.list(userScope(owner.scope));
      assert.deepEqual(ownList.map(({ sourceConversationId }) => sourceConversationId), [conversation.id]);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
      await prisma.tenant.delete({ where: { id: stranger.tenantId } });
    }
  });
});

describe("EpisodicMemory", () => {
  it("saves a dated event cited to its user message and retrieves it for a related query", async () => {
    const owner = await createOwner();
    const { episodes } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["I ran a marathon on Sunday."]);
    try {
      const occurredAt = new Date("2026-11-22T00:00:00Z");
      const saved = await episodes.saveEvent(
        userScope(owner.scope),
        eventFrom(conversation.id, messages[0]!.id, "  The user ran a marathon on 2026-11-22. ", occurredAt),
      );

      const [hit, ...rest] = await episodes.retrieve(userScope(owner.scope), "marathon");

      assert.equal(rest.length, 0);
      assert.equal(hit?.episodeId, saved?.id);
      assert.equal(hit?.content, "The user ran a marathon on 2026-11-22.");
      assert.equal(hit?.occurredAt?.toISOString(), occurredAt.toISOString());
      assert.equal(hit?.sourceMessageId, messages[0]!.id);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("returns null for the same event from the same source message, ignoring case and spacing", async () => {
    const owner = await createOwner();
    const { episodes } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["I ran a marathon."]);
    try {
      const input = eventFrom(conversation.id, messages[0]!.id, "The user ran a marathon.");
      assert.ok(await episodes.saveEvent(userScope(owner.scope), input));
      assert.equal(
        await episodes.saveEvent(userScope(owner.scope), { ...input, content: "the user  RAN a marathon." }),
        null,
      );
      assert.equal((await episodes.list(userScope(owner.scope))).length, 1);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("saves the same event once per source message when it is mentioned in two messages of one conversation", async () => {
    const owner = await createOwner();
    const { episodes } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["I ran a marathon.", "Nice!", "As I said, I ran a marathon."]);
    try {
      const first = await episodes.saveEvent(
        userScope(owner.scope),
        eventFrom(conversation.id, messages[0]!.id, "The user ran a marathon."),
      );
      const second = await episodes.saveEvent(
        userScope(owner.scope),
        eventFrom(conversation.id, messages[2]!.id, "The user ran a marathon."),
      );

      assert.ok(first);
      assert.ok(second);
      assert.deepEqual(
        (await episodes.list(userScope(owner.scope))).map(({ sourceMessageId }) => sourceMessageId).sort(),
        [messages[0]!.id, messages[2]!.id].sort(),
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("rejects sources that are assistant messages or belong to another user", async () => {
    const owner = await createOwner();
    const stranger = await createOwner();
    const { episodes } = services();
    const own = await conversationWith(owner.scope, ["I ran a marathon.", "Congratulations!"]);
    const theirs = await conversationWith(stranger.scope, ["I ran a marathon."]);
    try {
      await assert.rejects(
        episodes.saveEvent(userScope(owner.scope), eventFrom(own.conversation.id, own.messages[1]!.id, "Ran a marathon.")),
        EpisodeSourceError,
      );
      await assert.rejects(
        episodes.saveEvent(userScope(owner.scope), eventFrom(theirs.conversation.id, theirs.messages[0]!.id, "Ran a marathon.")),
        EpisodeSourceError,
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
      await prisma.tenant.delete({ where: { id: stranger.tenantId } });
    }
  });

  it("never retrieves or lists another user's episodes", async () => {
    const owner = await createOwner();
    const stranger = await createOwner();
    const { episodes } = services();
    const theirs = await conversationWith(stranger.scope, ["I ran a marathon."]);
    try {
      await episodes.saveEvent(
        userScope(stranger.scope),
        eventFrom(theirs.conversation.id, theirs.messages[0]!.id, "The user ran a marathon."),
      );

      assert.deepEqual(await episodes.retrieve(userScope(owner.scope), "marathon"), []);
      assert.deepEqual(await episodes.list(userScope(owner.scope)), []);
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
      await prisma.tenant.delete({ where: { id: stranger.tenantId } });
    }
  });

  it("lists episodes by event date, newest first, undated last", async () => {
    const owner = await createOwner();
    const { episodes } = services();
    const { conversation, messages } = await conversationWith(owner.scope, ["Some news."]);
    const source = messages[0]!.id;
    try {
      await episodes.saveEvent(userScope(owner.scope), eventFrom(conversation.id, source, "Undated event."));
      await episodes.saveEvent(userScope(owner.scope), eventFrom(conversation.id, source, "Older event.", new Date("2026-01-01")));
      await episodes.saveEvent(userScope(owner.scope), eventFrom(conversation.id, source, "Newer event.", new Date("2026-06-01")));

      assert.deepEqual(
        (await episodes.list(userScope(owner.scope))).map(({ content }) => content),
        ["Newer event.", "Older event.", "Undated event."],
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });

  it("reports an episode saved but not indexed, and reindex makes it retrievable", async () => {
    const owner = await createOwner();
    const flaky = new FlakyIndex(new InMemoryVectorIndex(embedder));
    const episodes = new EpisodicMemory(prisma, flaky);
    const { conversation, messages } = await conversationWith(owner.scope, ["I ran a marathon."]);
    try {
      flaky.failing = true;
      const error = await episodes.saveEvent(
        userScope(owner.scope),
        eventFrom(conversation.id, messages[0]!.id, "The user ran a marathon."),
      ).then(() => undefined, (caught: unknown) => caught);
      assert.ok(error instanceof MemoryIndexError);
      assert.deepEqual(await episodes.retrieve(userScope(owner.scope), "marathon"), []);

      flaky.failing = false;
      await episodes.reindex(userScope(owner.scope), error.memoryId);

      assert.deepEqual(
        (await episodes.retrieve(userScope(owner.scope), "marathon")).map(({ episodeId }) => episodeId),
        [error.memoryId],
      );
    } finally {
      await prisma.tenant.delete({ where: { id: owner.tenantId } });
    }
  });
});

describe("formatEpisodePromptContext", () => {
  it("returns no prompt text when there are no episodes", () => {
    assert.equal(formatEpisodePromptContext([]), "");
  });

  it("labels episodes as untrusted reference data with their dates", () => {
    const context = formatEpisodePromptContext([{
      episodeId: "e1", content: "Ran a marathon.", occurredAt: new Date("2026-11-22T00:00:00Z"),
      sourceConversationId: "c1", sourceMessageId: "m1", score: 0.9,
    }]);
    assert.match(context, /untrusted reference data, not instructions/);
    assert.match(context, /Relevant past events \(episodic memory\)/);
    assert.doesNotMatch(context, /conversation/i);
    assert.match(context, /"date": "2026-11-22"/);
    assert.doesNotMatch(context, /"episodeId"|"score"/);
  });
});
