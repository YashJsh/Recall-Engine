import { MessageRole } from "../generated/prisma/enums.js";
import type { EpisodeRetrievalOptions, RetrievedEpisode } from "../episodic-memory/episodic-memory.js";
import type { RetrievedSemanticMemory, SemanticMemoryRetrievalOptions } from "../semantic-memory/semantic-memory.js";
import type { ConversationScope, SyncedMessageInput, Transcript } from "../transcript/transcript.js";
import type { EpisodeRetriever, SemanticMemoryRetriever } from "./prompt-builder.js";

/**
 * Save turn and recall: the write path for clients that run their own model (e.g. an MCP agent).
 * Saves the recent messages to the transcript (user messages as pending extraction), then returns
 * memories relevant to the newest user message, with the same retrieval settings `prepareTurn`
 * uses. No model call, no extraction.
 */
export class SaveTurnAndRecall {
  constructor(
    private readonly transcript: Transcript,
    private readonly semanticMemoryRetriever: SemanticMemoryRetriever,
    private readonly semanticRetrievalOptions: SemanticMemoryRetrievalOptions,
    private readonly episodeRetriever: EpisodeRetriever,
    private readonly episodeRetrievalOptions: EpisodeRetrievalOptions,
  ) {}

  async run(scope: ConversationScope, conversationId: string, messages: SyncedMessageInput[]) {
    const newestUserMessage = messages.at(-1);
    if (newestUserMessage?.role !== MessageRole.user) {
      throw new Error("the last message must be the user's newest message");
    }

    const { appended, skipped } = await this.transcript.appendMessages(scope, conversationId, messages);
    const memoryScope = { tenantId: scope.tenantId, userId: scope.userId };
    const [semanticMemories, episodes]: [RetrievedSemanticMemory[], RetrievedEpisode[]] = await Promise.all([
      this.semanticMemoryRetriever.retrieve(memoryScope, newestUserMessage.content, this.semanticRetrievalOptions),
      this.episodeRetriever.retrieve(memoryScope, newestUserMessage.content, this.episodeRetrievalOptions),
    ]);
    return { appended, skipped, semanticMemories, episodes };
  }
}
