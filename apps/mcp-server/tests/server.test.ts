import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connectRecallEngine, type RecallEngine, type RecallMemoryScope } from "@recall/engine";
import { Pool } from "pg";
import { createRecallMcpServer } from "../src/server.js";

// Used only to delete the test tenants afterwards; the engine has no tenant deletion API.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tenant = `mcp-server-test-${randomUUID()}`;
let engine: RecallEngine;
const clients: Client[] = [];

async function connectClient(
  scope: RecallMemoryScope,
  serverEngine: RecallEngine = engine,
): Promise<Client> {
  const server = createRecallMcpServer(serverEngine, { scope });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "recall-mcp-test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return client;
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
  memories: { message: string; fact?: string; episodes?: Array<{ content: string; occurredAt: Date | null }> },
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
  for (const episode of memories.episodes ?? []) {
    await engine.episodicMemory.saveEvent({ scope: userScope, ...episode, ...source });
  }
}

before(async () => {
  engine = await connectRecallEngine();
});

after(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await engine?.close();
  await pool.query('DELETE FROM "Tenant" WHERE "externalId" = $1', [tenant]);
  await pool.end();
});

describe("Recall MCP server", () => {
  it("lists exactly recall and list_episodes, with no identity arguments", async () => {
    const client = await connectClient(await scopeFor("alice"));

    const { tools } = await client.listTools();

    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_episodes", "recall"]);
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
});
