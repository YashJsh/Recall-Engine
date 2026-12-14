import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type {
  RecallEngine,
  RecallEpisode,
  RecallMemoryScope,
  RecallRetrievedEpisode,
  RecallRetrievedSemanticMemory,
} from "@recall/engine";

export interface RecallMcpServerConfig {
  /** Whose memory this server reads. Fixed at startup; tools never take identity arguments. */
  scope: RecallMemoryScope;
  /** Receives tool failures (unprefixed). Defaults to stderr, because stdout belongs to the MCP protocol. */
  log?: (message: string) => void;
}

const SERVER_INFO = { name: "recall", version: "0.1.0" };

const INSTRUCTIONS = [
  "Recall gives you long-term memory about the user: durable facts (semantic memories) and dated past events (episodes).",
  "- Call `recall` with a short query when earlier context about the user could help with the current request.",
  "- Call `list_episodes` to see what the user has been up to recently.",
  "Memory belongs to the user who configured this server; you never pass an identity.",
].join("\n");

/**
 * Builds the Recall MCP server for one memory scope. Transport-agnostic: the caller connects it
 * to stdio, an in-memory transport in tests, or anything else. Each tool maps directly to engine
 * calls; the server holds no memory logic.
 */
export function createRecallMcpServer(engine: RecallEngine, config: RecallMcpServerConfig): McpServer {
  const { scope } = config;
  const userScope = { tenantId: scope.tenantId, userId: scope.userId };
  const log = config.log ?? ((message: string) => process.stderr.write(`recall-mcp: ${message}\n`));
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });

  server.registerTool(
    "recall",
    {
      title: "Recall memory",
      description: "Search the user's long-term memory (durable facts and past events) for anything relevant to a query.",
      inputSchema: {
        query: z.string().trim().min(1).describe("What to look for, in plain words."),
        limit: z.number().int().min(1).max(20).optional()
          .describe("Most results to return of each kind. Defaults to 5."),
      },
    },
    ({ query, limit = 5 }) => runTool("recall", log, async () => {
      const [facts, episodes] = await Promise.all([
        engine.semanticMemory.retrieve(userScope, query, { limit }),
        engine.episodicMemory.retrieve(userScope, query, { limit }),
      ]);
      return formatRecall(facts, episodes);
    }),
  );

  server.registerTool(
    "list_episodes",
    {
      title: "List recent episodes",
      description: "List the user's past events, newest first.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional()
          .describe("Most episodes to return. Defaults to 10."),
      },
    },
    ({ limit = 10 }) => runTool("list_episodes", log, async () => {
      return formatEpisodeList(await engine.episodicMemory.list(userScope, { limit }));
    }),
  );

  return server;
}

/** Turns a thrown error into an MCP tool error, so one failed call never takes the server down. */
async function runTool(
  name: string,
  log: (message: string) => void,
  produceText: () => Promise<string>,
): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: await produceText() }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`${name} failed: ${message}`);
    return { isError: true, content: [{ type: "text", text: `${name} failed: ${shortMessage(message)}` }] };
  }
}

/** Driver errors (Prisma, Qdrant) can be long and multi-line; the agent gets the first line, capped. */
function shortMessage(message: string): string {
  const firstLine = message.trim().split("\n")[0] ?? "";
  return firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine;
}

function formatRecall(facts: RecallRetrievedSemanticMemory[], episodes: RecallRetrievedEpisode[]): string {
  if (facts.length === 0 && episodes.length === 0) return "No relevant memories found.";
  const sections: string[] = [];
  if (facts.length > 0) {
    sections.push([
      "Semantic memories (durable facts about the user):",
      ...facts.map((fact) => `- [${fact.category}] ${fact.content}`),
    ].join("\n"));
  }
  if (episodes.length > 0) {
    sections.push([
      "Episodes (past events, with dates):",
      ...episodes.map(formatEpisodeLine),
    ].join("\n"));
  }
  return sections.join("\n\n");
}

function formatEpisodeList(episodes: RecallEpisode[]): string {
  if (episodes.length === 0) return "No episodes saved yet.";
  return [
    "Episodes (past events, newest first):",
    ...episodes.map(formatEpisodeLine),
  ].join("\n");
}

function formatEpisodeLine(episode: { content: string; occurredAt: Date | null }): string {
  const date = episode.occurredAt ? episode.occurredAt.toISOString().slice(0, 10) : "undated";
  return `- [${date}] ${episode.content}`;
}
