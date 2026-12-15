import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  connectRecallEngine,
  type RecallEngine,
  type RecallMemoryScope,
  type RecallSemanticFactExtractor,
  type RecallSemanticMemoryCategory,
} from "@recall/engine";
import { Pool } from "pg";
import { BackgroundExtraction } from "../src/background-extraction.js";
import { createRecallMcpServer } from "../src/server.js";

// Used only to delete the test tenants afterwards; the engine has no tenant deletion API.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tenant = `mcp-server-test-${randomUUID()}`;
let engine: RecallEngine;
const clients: Client[] = [];
const extractions: BackgroundExtraction[] = [];

/** What the scripted extractor returns for each user message, and an optional gate it waits on. */
const extractionScript = new Map<string, Array<{ content: string; category: RecallSemanticMemoryCategory }>>();
let extractionGate: Promise<void> | undefined;
const scriptedExtractor: RecallSemanticFactExtractor = {
  async extract({ messages, targets }) {
    await extractionGate;
    const targetIds = new Set(targets.map((target) => target.id));
    return messages.filter((message) => targetIds.has(message.id)).flatMap((target) =>
      (extractionScript.get(target.content) ?? []).map((fact) => ({
        ...fact, kind: "fact" as const, durability: 0.9, occurredAt: null, sourceMessageId: target.id,
      })));
  },
};

/** A connected client, plus the server's background extraction so tests can wait for it. */
async function connectSession(
  scope: RecallMemoryScope,
  serverEngine: RecallEngine = engine,
): Promise<{ client: Client; extraction: BackgroundExtraction }> {
  const userScope = { tenantId: scope.tenantId, userId: scope.userId };
  const extraction = new BackgroundExtraction(serverEngine, userScope, () => undefined);
  extractions.push(extraction);
  const server = await createRecallMcpServer(serverEngine, { scope, extraction });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "recall-mcp-test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return { client, extraction };
}

async function connectClient(
  scope: RecallMemoryScope,
  serverEngine: RecallEngine = engine,
): Promise<Client> {
  return (await connectSession(scope, serverEngine)).client;
}

function scopeFor(userExternalId: string): Promise<RecallMemoryScope> {
  return engine.identities.ensureScope({ tenant, userExternalId, sessionExternalId: randomUUID() });
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((part) => part.text ?? "").join("\n");
}

/** Saves one user message, then any fact and episodes cited to it. */
async function seedMemories(
  scope: RecallMemoryScope,
  memories: {
    message: string;
    fact?: string;
    facts?: Array<{ content: string; category: RecallSemanticMemoryCategory }>;
    episodes?: Array<{ content: string; occurredAt: Date | null }>;
  },
): Promise<void> {
  const userScope = { tenantId: scope.tenantId, userId: scope.userId };
  const conversation = await engine.conversations.create(scope);
  const prepared = await engine.conversations.prepareTurn({
    scope,
    conversationId: conversation.id,
    systemPrompt: "Answer clearly.",
    userMessage: memories.message,
  });
  const source = { sourceConversationId: conversation.id, sourceMessageId: prepared.userMessage.id };
  if (memories.fact) {
    await engine.semanticMemory.saveFact({ scope: userScope, content: memories.fact, category: "preference", ...source });
  }
  for (const fact of memories.facts ?? []) {
    await engine.semanticMemory.saveFact({ scope: userScope, ...fact, ...source });
  }
  for (const episode of memories.episodes ?? []) {
    await engine.episodicMemory.saveEvent({ scope: userScope, ...episode, ...source });
  }
}

before(async () => {
  engine = await connectRecallEngine({ semanticFactExtractor: scriptedExtractor });
});

after(async () => {
  await Promise.all(extractions.map((extraction) => extraction.idle()));
  await Promise.all(clients.map((client) => client.close()));
  await engine?.close();
  await pool.query('DELETE FROM "Tenant" WHERE "externalId" = $1', [tenant]);
  await pool.end();
});

describe("Recall MCP server", () => {
  it("lists exactly recall, list_episodes, and sync_turn, with no identity arguments", async () => {
    const client = await connectClient(await scopeFor("alice"));

    const { tools } = await client.listTools();

    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_episodes", "recall", "sync_turn"]);
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      for (const identityArgument of ["tenant", "tenantId", "user", "userId", "session", "sessionId"]) {
        assert.ok(!properties.includes(identityArgument), `${tool.name} takes ${identityArgument}`);
      }
    }
    assert.deepEqual(
      Object.keys(tools.find((tool) => tool.name === "recall")!.inputSchema.properties ?? {}).sort(),
      ["limit", "query"],
    );
    assert.deepEqual(
      Object.keys(tools.find((tool) => tool.name === "list_episodes")!.inputSchema.properties ?? {}),
      ["limit"],
    );
    assert.deepEqual(
      Object.keys(tools.find((tool) => tool.name === "sync_turn")!.inputSchema.properties ?? {}),
      ["messages"],
    );
  });

  it("recalls the scope's semantic memories and episodes, labelled by kind with dates", async () => {
    const scope = await scopeFor("recall-user");
    await seedMemories(scope, {
      message: "I am vegetarian, and I moved to Berlin on December 7th.",
      fact: "The user is vegetarian.",
      episodes: [{ content: "The user moved to Berlin.", occurredAt: new Date("2026-12-07T00:00:00Z") }],
    });
    const client = await connectClient(scope);

    const factResult = await client.callTool({ name: "recall", arguments: { query: "Is the user vegetarian?" } });
    const episodeResult = await client.callTool({ name: "recall", arguments: { query: "When did the user move to Berlin?" } });

    assert.equal(factResult.isError, undefined);
    assert.match(textOf(factResult), /Semantic memories[^\n]*:\n- \[preference\] The user is vegetarian\./);
    assert.match(textOf(episodeResult), /Episodes[^\n]*:\n- \[2026-12-07\] The user moved to Berlin\./);
  });

  it("lists episodes newest first and respects limit", async () => {
    const scope = await scopeFor("episode-user");
    await seedMemories(scope, {
      message: "I started a new job in October, got a dog in November, and ran a marathon in December.",
      episodes: [
        { content: "The user started a new job.", occurredAt: new Date("2026-10-01T00:00:00Z") },
        { content: "The user ran a marathon.", occurredAt: new Date("2026-12-01T00:00:00Z") },
        { content: "The user got a dog.", occurredAt: new Date("2026-11-01T00:00:00Z") },
      ],
    });
    const client = await connectClient(scope);

    const all = textOf(await client.callTool({ name: "list_episodes", arguments: {} }));
    const limited = textOf(await client.callTool({ name: "list_episodes", arguments: { limit: 2 } }));

    assert.deepEqual(all.split("\n").slice(1), [
      "- [2026-12-01] The user ran a marathon.",
      "- [2026-11-01] The user got a dog.",
      "- [2026-10-01] The user started a new job.",
    ]);
    assert.deepEqual(limited.split("\n").slice(1), [
      "- [2026-12-01] The user ran a marathon.",
      "- [2026-11-01] The user got a dog.",
    ]);
  });

  it("keeps two users' memory apart", async () => {
    const owner = await scopeFor("isolation-owner");
    await seedMemories(owner, {
      message: "My favourite programming language is Haskell, and I visited Lisbon in June.",
      fact: "The user's favourite programming language is Haskell.",
      episodes: [{ content: "The user visited Lisbon.", occurredAt: new Date("2026-06-15T00:00:00Z") }],
    });
    const ownerClient = await connectClient(owner);
    const otherClient = await connectClient(await scopeFor("isolation-other"));

    const ownerRecall = textOf(await ownerClient.callTool({ name: "recall", arguments: { query: "favourite programming language" } }));
    const otherRecall = textOf(await otherClient.callTool({ name: "recall", arguments: { query: "favourite programming language" } }));
    const otherEpisodes = textOf(await otherClient.callTool({ name: "list_episodes", arguments: {} }));

    assert.match(ownerRecall, /Haskell/);
    assert.equal(otherRecall, "No relevant memories found.");
    assert.equal(otherEpisodes, "No episodes saved yet.");
  });

  it("returns an engine failure as a tool error and keeps answering", async () => {
    let failNextCall = true;
    const flakyEngine: RecallEngine = {
      ...engine,
      episodicMemory: {
        ...engine.episodicMemory,
        async list(scope, options) {
          if (failNextCall) {
            failNextCall = false;
            throw new Error("Qdrant is unavailable");
          }
          return engine.episodicMemory.list(scope, options);
        },
      },
    };
    const client = await connectClient(await scopeFor("failure-user"), flakyEngine);

    const failed = await client.callTool({ name: "list_episodes", arguments: {} });
    const recovered = await client.callTool({ name: "list_episodes", arguments: {} });

    assert.equal(failed.isError, true);
    assert.match(textOf(failed), /list_episodes failed: Qdrant is unavailable/);
    assert.equal(recovered.isError, undefined);
    assert.equal(textOf(recovered), "No episodes saved yet.");
  });

  it("starts each session with the user's profile and the tool guidance in its instructions", async () => {
    const scope = await scopeFor("profile-user");
    await seedMemories(scope, {
      message: "I'm Maya, a backend engineer. I like short answers. This project uses Postgres.",
      facts: [
        { content: "The user is a backend engineer named Maya.", category: "profile" },
        { content: "The user prefers short answers.", category: "preference" },
        { content: "The project uses Postgres.", category: "project_fact" },
      ],
    });
    const client = await connectClient(scope);

    const instructions = client.getInstructions() ?? "";

    assert.match(instructions, /`recall`/);
    assert.match(instructions, /`list_episodes`/);
    assert.match(instructions, /Known about this user[^\n]*\n- \[preference\] The user prefers short answers\.\n- \[profile\] The user is a backend engineer named Maya\./);
    assert.doesNotMatch(instructions, /Postgres/);
  });

  it("caps the profile in the instructions by fact count and by size", async () => {
    const manyShort = await scopeFor("many-short-facts-user");
    await seedMemories(manyShort, {
      message: "Lots of things about me.",
      facts: Array.from({ length: 25 }, (_, i) => ({ content: `Short fact number ${i + 1}.`, category: "profile" as const })),
    });
    const manyLong = await scopeFor("many-long-facts-user");
    const padding = "and they mention it often in conversation ".repeat(4);
    await seedMemories(manyLong, {
      message: "Long things about me.",
      facts: Array.from({ length: 20 }, (_, i) => ({ content: `Long fact ${i + 1}: the user likes topic ${i + 1} ${padding}`.trim(), category: "preference" as const })),
    });

    const profileLines = (instructions: string) => instructions.split("\n").filter((line) => /^- \[(profile|preference)\]/.test(line));
    const shortLines = profileLines((await connectClient(manyShort)).getInstructions() ?? "");
    const longLines = profileLines((await connectClient(manyLong)).getInstructions() ?? "");

    // At most 20 facts, newest first: facts 25 down to 6.
    assert.equal(shortLines.length, 20);
    assert.equal(shortLines[0], "- [profile] Short fact number 25.");
    assert.equal(shortLines[19], "- [profile] Short fact number 6.");
    // About 500 tokens (2,000 characters) of facts: the newest fit, the oldest are dropped.
    assert.ok(longLines.length > 0 && longLines.length < 20, `${longLines.length} long facts shown`);
    assert.ok(longLines.join("\n").length <= 2_000);
    assert.match(longLines[0]!, /^- \[preference\] Long fact 20:/);
  });

  it("gives a user with no profile facts the tool guidance only", async () => {
    const client = await connectClient(await scopeFor("no-facts-user"));

    const instructions = client.getInstructions() ?? "";

    assert.match(instructions, /`recall`/);
    assert.doesNotMatch(instructions, /Known about this user/);
  });

  it("saves the session's messages in one conversation and returns memories for the newest user message", async () => {
    const scope = await scopeFor("sync-user");
    await seedMemories(scope, {
      message: "I am vegetarian.",
      fact: "The user is vegetarian.",
    });
    const client = await connectClient(scope);
    const conversationsBefore = await engine.conversations.list(scope);

    const first = await client.callTool({ name: "sync_turn", arguments: { messages: [
      { role: "user", content: "Suggest a vegetarian dinner recipe." },
    ] } });
    const second = await client.callTool({ name: "sync_turn", arguments: { messages: [
      { role: "user", content: "Suggest a vegetarian dinner recipe." },
      { role: "assistant", content: "Try a chickpea curry." },
      { role: "user", content: "Something quicker, please." },
    ] } });

    assert.equal(first.isError, undefined);
    assert.match(textOf(first), /^Saved 1 new message\./);
    assert.match(textOf(first), /Semantic memories[^\n]*:\n- \[preference\] The user is vegetarian\./);
    assert.match(textOf(second), /^Saved 2 new messages \(1 already saved\)\./);
    const conversations = await engine.conversations.list(scope);
    assert.equal(conversations.length, conversationsBefore.length + 1);
    const synced = conversations.find((c) => !conversationsBefore.some((before) => before.id === c.id))!;
    assert.deepEqual(
      (await engine.conversations.listMessages(scope, synced.id)).map((m) => [m.role, m.content]),
      [
        ["user", "Suggest a vegetarian dinner recipe."],
        ["assistant", "Try a chickpea curry."],
        ["user", "Something quicker, please."],
      ],
    );
  });

  it("rejects sync_turn input that breaks the limits with a clear tool error", async () => {
    const scope = await scopeFor("sync-limits-user");
    const client = await connectClient(scope);
    const conversationsBefore = (await engine.conversations.list(scope)).length;

    const tooMany = await client.callTool({ name: "sync_turn", arguments: {
      messages: Array.from({ length: 21 }, (_, i) => ({ role: "user", content: `Message ${i + 1}` })),
    } });
    const endsWithAssistant = await client.callTool({ name: "sync_turn", arguments: { messages: [
      { role: "user", content: "Hi there." },
      { role: "assistant", content: "Hello! How can I help?" },
    ] } });

    assert.equal(tooMany.isError, true);
    assert.match(textOf(tooMany), /at most 20 messages/);
    assert.equal(endsWithAssistant.isError, true);
    assert.match(textOf(endsWithAssistant), /last message must be the user's newest message/);
    assert.equal((await engine.conversations.list(scope)).length, conversationsBefore, "nothing was saved");
  });

  it("returns from sync_turn before extraction finishes, and a later session recalls the fact", async () => {
    const scope = await scopeFor("extraction-user");
    extractionScript.set("I'm learning Rust these days.", [{ content: "The user is learning Rust.", category: "profile" }]);
    let openGate!: () => void;
    extractionGate = new Promise((resolve) => { openGate = resolve; });
    const { client, extraction } = await connectSession(scope);

    try {
      const synced = await client.callTool({ name: "sync_turn", arguments: { messages: [
        { role: "user", content: "I'm learning Rust these days." },
      ] } });
      assert.match(textOf(synced), /^Saved 1 new message\./);
      assert.doesNotMatch(textOf(synced), /learning Rust/, "extraction is still waiting at the gate");
    } finally {
      openGate();
      extractionGate = undefined;
    }
    await extraction.idle();

    const later = await connectClient(await engine.identities.ensureScope({
      tenant, userExternalId: "extraction-user", sessionExternalId: randomUUID(),
    }));
    const recalled = await later.callTool({ name: "sync_turn", arguments: { messages: [
      { role: "user", content: "Which programming language am I learning?" },
    ] } });
    assert.match(textOf(recalled), /- \[profile\] The user is learning Rust\./);
  });

  it("extracts messages left pending by an earlier process when a session starts", async () => {
    const scope = await scopeFor("catch-up-user");
    extractionScript.set("My favourite editor is Helix.", [{ content: "The user's favourite editor is Helix.", category: "preference" }]);
    const conversation = await engine.conversations.create(scope);
    await engine.conversations.appendMessages(scope, conversation.id, [
      { role: "user", content: "My favourite editor is Helix." },
    ]);

    const { client, extraction } = await connectSession(await engine.identities.ensureScope({
      tenant, userExternalId: "catch-up-user", sessionExternalId: randomUUID(),
    }));
    await extraction.idle();

    const recalled = await client.callTool({ name: "recall", arguments: { query: "favourite editor" } });
    assert.match(textOf(recalled), /- \[preference\] The user's favourite editor is Helix\./);
  });
});
