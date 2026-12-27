import { MessageRole } from "../generated/prisma/enums.js";
import type { ConversationPromptBuildResult, ConversationPromptBuilder } from "./prompt-builder.js";
import {
  ConversationTurnOrderError,
  type ConversationScope,
  type Transcript,
} from "../transcript/transcript.js";
import {
  EXTRACTION_CONTEXT_LIMIT,
  type AutomaticSemanticMemoryResult,
  type ExtractAndSaveOptions,
} from "../extraction/extraction-service.js";
import type { ExtractionMessage } from "../extraction/extractor.js";
import type { SemanticMemoryScope } from "../semantic-memory/semantic-memory.js";

export { ConversationTurnOrderError };

/** The newest user message plus reference-only context. */
const EXTRACTION_MESSAGE_LIMIT = EXTRACTION_CONTEXT_LIMIT + 1;

type PersistedMessage = NonNullable<
  Awaited<ReturnType<Transcript["getMessageById"]>>
>;

type PreparedTurnReference = {
  conversationId: string;
  userMessage: Pick<PersistedMessage, "id" | "sequenceNo" | "content">;
};

export interface PreparedConversationTurn {
  conversationId: string;
  userMessage: Pick<PersistedMessage, "id" | "sequenceNo" | "role" | "content">;
  prompt: ConversationPromptBuildResult;
}

export type SemanticMemoryTurnOutcome =
  | { status: "success"; result: AutomaticSemanticMemoryResult }
  | { status: "failed"; error: string };

export interface CompletedConversationTurn {
  assistantMessage: PersistedMessage;
  semanticMemory: SemanticMemoryTurnOutcome;
}

export class PreparedConversationTurnError extends Error {
  constructor() {
    super("The prepared user message is missing, modified, or outside the supplied conversation scope");
    this.name = "PreparedConversationTurnError";
  }
}

export class ConversationPromptPreparationError extends Error {
  constructor(
    readonly persistedUserMessageId: string,
    readonly persistedUserMessageSequenceNo: number,
    options?: ErrorOptions,
  ) {
    super(
      "The user message was saved, but prompt preparation failed; retry with its persisted message ID to avoid duplicating it",
      options,
    );
    this.name = "ConversationPromptPreparationError";
  }
}

export interface SemanticMemoryTurnExtractor {
  extractAndSave(
    scope: SemanticMemoryScope,
    sourceConversationId: string,
    messages: ExtractionMessage[],
    options?: ExtractAndSaveOptions,
  ): Promise<AutomaticSemanticMemoryResult>;
}

/** Memory-side turn lifecycle; the consuming application calls its own chat model between these methods. */
export class ConversationTurnMemoryService {
  constructor(
    private readonly transcript: Transcript,
    private readonly promptBuilder: ConversationPromptBuilder,
    private readonly semanticMemoryExtractor: SemanticMemoryTurnExtractor,
  ) {}

  async prepareTurn(
    scope: ConversationScope,
    conversationId: string,
    systemPrompt: string,
    userContent: string,
    resumeUserMessageId?: string,
  ): Promise<PreparedConversationTurn> {
    if (!systemPrompt.trim()) throw new Error("systemPrompt must not be empty");
    if (!userContent.trim()) throw new Error("userContent must not be empty");

    let userMessage: PersistedMessage;
    if (resumeUserMessageId !== undefined) {
      if (!resumeUserMessageId.trim()) throw new PreparedConversationTurnError();
      const persisted = await this.transcript.getMessageById(scope, conversationId, resumeUserMessageId);
      if (!persisted
        || persisted.role !== MessageRole.user
        || persisted.content !== userContent) {
        throw new PreparedConversationTurnError();
      }
      await this.assertNoLaterMessages(scope, conversationId, persisted.sequenceNo);
      userMessage = persisted;
    } else {
      userMessage = await this.transcript.appendMessage(scope, conversationId, {
        role: MessageRole.user,
        content: userContent,
      });
    }

    let prompt: ConversationPromptBuildResult;
    try {
      prompt = await this.promptBuilder.build(scope, conversationId, systemPrompt, userMessage.content);
    } catch (error) {
      throw new ConversationPromptPreparationError(userMessage.id, userMessage.sequenceNo, { cause: error });
    }
    if (resumeUserMessageId !== undefined) {
      await this.assertNoLaterMessages(scope, conversationId, userMessage.sequenceNo);
    }

    return {
      conversationId,
      userMessage: {
        id: userMessage.id,
        sequenceNo: userMessage.sequenceNo,
        role: userMessage.role,
        content: userMessage.content,
      },
      prompt,
    };
  }

  async completeTurn(
    scope: ConversationScope,
    preparedTurn: PreparedTurnReference,
    assistantContent: string,
  ): Promise<CompletedConversationTurn> {
    if (!assistantContent.trim()) throw new Error("assistantContent must not be empty");

    const persistedUserMessage = await this.transcript.getMessageById(
      scope,
      preparedTurn.conversationId,
      preparedTurn.userMessage.id,
    );
    if (!persistedUserMessage
      || persistedUserMessage.role !== MessageRole.user
      || persistedUserMessage.sequenceNo !== preparedTurn.userMessage.sequenceNo
      || persistedUserMessage.content !== preparedTurn.userMessage.content) {
      throw new PreparedConversationTurnError();
    }

    const { assistantMessage, extractionClaim } = await this.transcript.appendAssistantReplyAfter(
      scope,
      preparedTurn.conversationId,
      persistedUserMessage,
      assistantContent,
    );

    const extractionScope: SemanticMemoryScope = {
      tenantId: scope.tenantId,
      userId: scope.userId,
    };
    let semanticMemory: SemanticMemoryTurnOutcome;
    try {
      const messages = await this.loadExtractionContext(scope, preparedTurn.conversationId, persistedUserMessage);
      const result = await this.semanticMemoryExtractor.extractAndSave(
        extractionScope,
        preparedTurn.conversationId,
        messages,
      );
      semanticMemory = { status: "success", result };
    } catch (error) {
      semanticMemory = {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // The reply is saved and the outcome is known, so a failed update here must not fail the turn:
    // the claim runs out and a pending extraction run tries the message again.
    await (semanticMemory.status === "success"
      ? this.transcript.markExtracted(extractionScope, extractionClaim.messageId)
      : this.transcript.failExtraction(extractionScope, extractionClaim)
    ).catch(() => undefined);

    return { assistantMessage, semanticMemory };
  }

  private async loadExtractionContext(
    scope: ConversationScope,
    conversationId: string,
    userMessage: PersistedMessage,
  ): Promise<ExtractionMessage[]> {
    const messages = await this.transcript.listMessages(scope, conversationId, {
      afterSequenceNo: Math.max(0, userMessage.sequenceNo - EXTRACTION_MESSAGE_LIMIT),
      throughSequenceNo: userMessage.sequenceNo,
      limit: EXTRACTION_MESSAGE_LIMIT,
    });
    const extractionMessages = messages.flatMap((message): ExtractionMessage[] => {
      if (message.role !== MessageRole.user && message.role !== MessageRole.assistant) return [];
      return [{ id: message.id, role: message.role, content: message.content }];
    });
    if (extractionMessages.at(-1)?.id !== userMessage.id) {
      throw new PreparedConversationTurnError();
    }
    return extractionMessages;
  }

  private async assertNoLaterMessages(
    scope: ConversationScope,
    conversationId: string,
    sequenceNo: number,
  ): Promise<void> {
    const laterMessages = await this.transcript.listMessages(scope, conversationId, {
      afterSequenceNo: sequenceNo,
      limit: 1,
    });
    if (laterMessages.length > 0) throw new ConversationTurnOrderError();
  }
}
