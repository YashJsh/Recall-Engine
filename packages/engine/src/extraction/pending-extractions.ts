import type { MemoryScope } from "../memory-index/memory-scope.js";
import type { ExtractionClaim, PendingExtractionMessage, Transcript } from "../transcript/transcript.js";
import type { SemanticMemoryTurnExtractor } from "../turn/conversation-turn.js";
import { EXTRACTION_CONTEXT_LIMIT, type AutomaticSemanticMemoryResult } from "./extraction-service.js";

/** Pending messages fetched per database read. */
const FETCH_SIZE = 50;
/** Most target messages in one extraction model call. */
export const EXTRACTION_BATCH_LIMIT = 10;

export interface ProcessedPendingExtraction {
  /** The batch's finished messages, extracted together in one model call. */
  messageIds: string[];
  conversationId: string;
  /** For the whole batch, so it can include memories of a message that is in `failed`. */
  result: AutomaticSemanticMemoryResult;
}

export interface FailedPendingExtraction {
  /** They stay pending until they run out of tries. */
  messageIds: string[];
  conversationId: string;
  error: string;
}

export interface PendingExtractionResult {
  processed: ProcessedPendingExtraction[];
  /** One entry per failed model call, or per message whose memories weren't all saved. Retried after their wait. */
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
 *   dedupe catch the repeats.
 * - A failed model call leaves the whole batch pending. When only a memory fails to save, just the
 *   message it came from stays pending.
 * - Failed messages are retried after a growing wait, one message per model call so a bad one can't
 *   hold back the rest, up to a limit of tries.
 */
export class PendingExtractions {
  constructor(
    private readonly transcript: Transcript,
    private readonly extractor: SemanticMemoryTurnExtractor,
  ) {}

  /** Once `signal` aborts, the current batch finishes and the rest stays pending. */
  async process(scope: MemoryScope, signal?: AbortSignal): Promise<PendingExtractionResult> {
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
        if (signal?.aborted) return { processed, failed };
        const batch: PendingExtractionMessage[] = [];
        const claims: ExtractionClaim[] = [];
        for (const message of unclaimed) {
          const claim = await this.transcript.claimForExtraction(scope, message.id);
          if (!claim) {
            passedOver.push(message.id);
            continue;
          }
          batch.push(message);
          claims.push(claim);
        }
        if (batch.length === 0) continue;
        const conversationId = batch[0]!.conversationId;
        const messageIds = batch.map(({ id }) => id);
        const saveErrors = new Map<string, unknown>();
        try {
          const result = await this.extractBatch(scope, conversationId, batch, saveErrors);
          const finished = messageIds.filter((id) => !saveErrors.has(id));
          for (const messageId of finished) await this.transcript.markExtracted(scope, messageId);
          if (finished.length > 0) processed.push({ messageIds: finished, conversationId, result });
          for (const claim of claims) {
            if (!saveErrors.has(claim.messageId)) continue;
            failed.push({ messageIds: [claim.messageId], conversationId, error: errorMessage(saveErrors.get(claim.messageId)) });
            passedOver.push(claim.messageId);
            await this.transcript.failExtraction(scope, claim).catch(() => undefined);
          }
        } catch (error) {
          failed.push({ messageIds, conversationId, error: errorMessage(error) });
          for (const claim of claims) {
            passedOver.push(claim.messageId);
            await this.transcript.failExtraction(scope, claim).catch(() => undefined);
          }
        }
      }
    }
  }

  private async extractBatch(
    scope: MemoryScope,
    conversationId: string,
    batch: PendingExtractionMessage[],
    /** Filled with the first error of each message whose memories weren't all saved. */
    saveErrors: Map<string, unknown>,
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
      onSaveError: (messageId, error) => {
        if (!saveErrors.has(messageId)) saveErrors.set(messageId, error);
      },
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Groups pending messages by conversation, in transcript order, chunked to the batch limit. A
 * message that was tried before gets a batch of its own.
 */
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
    let open: PendingExtractionMessage[] | undefined;
    for (const message of group) {
      if (message.extractionAttempts > 0) {
        chunks.push([message]);
        open = undefined;
      } else if (open && open.length < EXTRACTION_BATCH_LIMIT) {
        open.push(message);
      } else {
        open = [message];
        chunks.push(open);
      }
    }
    return chunks;
  });
}
