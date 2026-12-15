import type { MemoryScope } from "../memory-index/memory-scope.js";
import type { PendingExtractionMessage, Transcript } from "../transcript/transcript.js";
import type { SemanticMemoryTurnExtractor } from "../turn/conversation-turn.js";
import { EXTRACTION_CONTEXT_LIMIT, type AutomaticSemanticMemoryResult } from "./extraction-service.js";

/** Pending messages fetched per database read. */
const FETCH_SIZE = 50;
/** Most target messages in one extraction model call. */
export const EXTRACTION_BATCH_LIMIT = 20;
/** Long enough for one batch's model calls; a run that dies frees its claims after this. */
const CLAIM_LEASE_MS = 5 * 60 * 1000;

export interface ProcessedPendingExtraction {
  /** The batch's messages, extracted together in one model call. */
  messageIds: string[];
  conversationId: string;
  result: AutomaticSemanticMemoryResult;
}

export interface FailedPendingExtraction {
  /** The batch's messages; they stay pending. */
  messageIds: string[];
  conversationId: string;
  error: string;
}

export interface PendingExtractionResult {
  processed: ProcessedPendingExtraction[];
  /** One entry per failed batch. Still pending: the next run retries them. */
  failed: FailedPendingExtraction[];
}

/**
 * Extracts pending messages through the same extraction and save path as the turn flow, then
 * marks them extracted.
 * - Pending messages from one conversation are extracted in batches of up to
 *   EXTRACTION_BATCH_LIMIT, one model call per batch. Context comes from the stored transcript:
 *   the messages just before the batch and the ones between its targets.
 * - Each message is claimed first, so overlapping runs (e.g. two MCP clients for one user) never
 *   extract the same message twice.
 * - Messages are marked only after their memories are saved, so nothing is lost if the process
 *   exits mid-way: claims expire and a later run extracts them again, where comparison and episode
 *   dedupe catch the repeats. A failed batch leaves all its messages pending.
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
        limit: FETCH_SIZE,
      });
      if (pending.length === 0) return { processed, failed };

      for (const unclaimed of batches(pending)) {
        const batch: PendingExtractionMessage[] = [];
        for (const message of unclaimed) {
          if (await this.transcript.claimForExtraction(scope, message.id, CLAIM_LEASE_MS)) batch.push(message);
          else passedOver.push(message.id);
        }
        if (batch.length === 0) continue;
        const conversationId = batch[0]!.conversationId;
        const messageIds = batch.map(({ id }) => id);
        try {
          const result = await this.extractBatch(scope, conversationId, batch);
          for (const messageId of messageIds) await this.transcript.markExtracted(scope, messageId);
          processed.push({ messageIds, conversationId, result });
        } catch (error) {
          failed.push({ messageIds, conversationId, error: error instanceof Error ? error.message : String(error) });
          for (const messageId of messageIds) {
            passedOver.push(messageId);
            await this.transcript.releaseExtractionClaim(scope, messageId).catch(() => undefined);
          }
        }
      }
    }
  }

  private async extractBatch(
    scope: MemoryScope,
    conversationId: string,
    batch: PendingExtractionMessage[],
  ): Promise<AutomaticSemanticMemoryResult> {
    const first = batch[0]!;
    const last = batch.at(-1)!;
    const messages = [
      ...await this.transcript.listMessagesBefore(scope, conversationId, first.sequenceNo, EXTRACTION_CONTEXT_LIMIT),
      ...await this.transcript.listMessagesBetween(scope, conversationId, first.sequenceNo, last.sequenceNo),
    ];
    return this.extractor.extractAndSave(scope, conversationId, messages, {
      // Catch-up can run days later; "yesterday" means the day before the message was written.
      targets: batch.map(({ id, createdAt }) => ({ id, writtenAt: createdAt })),
    });
  }
}

/** Groups pending messages by conversation, in transcript order, chunked to the batch limit. */
function batches(pending: PendingExtractionMessage[]): PendingExtractionMessage[][] {
  const byConversation = new Map<string, PendingExtractionMessage[]>();
  for (const message of pending) {
    const group = byConversation.get(message.conversationId) ?? [];
    group.push(message);
    byConversation.set(message.conversationId, group);
  }
  return [...byConversation.values()].flatMap((group) => {
    group.sort((a, b) => a.sequenceNo - b.sequenceNo);
    const chunks: PendingExtractionMessage[][] = [];
    for (let start = 0; start < group.length; start += EXTRACTION_BATCH_LIMIT) {
      chunks.push(group.slice(start, start + EXTRACTION_BATCH_LIMIT));
    }
    return chunks;
  });
}
