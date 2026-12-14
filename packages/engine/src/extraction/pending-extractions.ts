import type { MemoryScope } from "../memory-index/memory-scope.js";
import type { Transcript } from "../transcript/transcript.js";
import type { SemanticMemoryTurnExtractor } from "../turn/conversation-turn.js";
import { EXTRACTION_CONTEXT_LIMIT, type AutomaticSemanticMemoryResult } from "./extraction-service.js";

const BATCH_SIZE = 50;
/** Long enough for one message's model calls; a run that dies frees its claim after this. */
const CLAIM_LEASE_MS = 5 * 60 * 1000;

export interface ProcessedPendingExtraction {
  messageId: string;
  conversationId: string;
  result: AutomaticSemanticMemoryResult;
}

export interface FailedPendingExtraction {
  messageId: string;
  conversationId: string;
  error: string;
}

export interface PendingExtractionResult {
  processed: ProcessedPendingExtraction[];
  /** Still pending: the next run retries them. */
  failed: FailedPendingExtraction[];
}

/**
 * Extracts pending messages through the same extraction and save path as the turn flow, then
 * marks them extracted.
 * - Each message is claimed first, so overlapping runs (e.g. two MCP clients for one user) never
 *   extract the same message twice.
 * - A message is marked only after its memories are saved, so nothing is lost if the process exits
 *   mid-way: its claim expires and a later run extracts it again, where comparison and episode
 *   dedupe catch the repeats.
 */
export class PendingExtractions {
  constructor(
    private readonly transcript: Transcript,
    private readonly extractor: SemanticMemoryTurnExtractor,
  ) {}

  async process(scope: MemoryScope): Promise<PendingExtractionResult> {
    const processed: ProcessedPendingExtraction[] = [];
    const failed: FailedPendingExtraction[] = [];
    /** Failed here, or claimed by another run: not fetched again in this run. */
    const passedOver: string[] = [];
    for (;;) {
      const pending = await this.transcript.listPendingExtractions(scope, {
        excludeIds: passedOver,
        limit: BATCH_SIZE,
      });
      if (pending.length === 0) return { processed, failed };

      for (const message of pending) {
        const { id: messageId, conversationId } = message;
        if (!await this.transcript.claimForExtraction(scope, messageId, CLAIM_LEASE_MS)) {
          passedOver.push(messageId);
          continue;
        }
        try {
          const context = await this.transcript.listMessagesBefore(
            scope,
            conversationId,
            message.sequenceNo,
            EXTRACTION_CONTEXT_LIMIT,
          );
          const result = await this.extractor.extractAndSave(
            scope,
            conversationId,
            [...context, { id: messageId, role: "user", content: message.content }],
            // Catch-up can run days later; "yesterday" means the day before the message was written.
            { currentDate: message.createdAt },
          );
          await this.transcript.markExtracted(scope, messageId);
          processed.push({ messageId, conversationId, result });
        } catch (error) {
          passedOver.push(messageId);
          failed.push({ messageId, conversationId, error: error instanceof Error ? error.message : String(error) });
          await this.transcript.releaseExtractionClaim(scope, messageId).catch(() => undefined);
        }
      }
    }
  }
}
