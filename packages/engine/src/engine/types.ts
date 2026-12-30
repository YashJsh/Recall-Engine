export type RecallMessageRole = "system" | "user" | "assistant" | "tool";
export type RecallSemanticMemoryCategory =
  | "identity_personal_life"
  | "relationships_social_life"
  | "career_education"
  | "goals_aspirations"
  | "preferences_beliefs"
  | "projects_instructions";
export type RecallSemanticMemoryStatus = "active" | "superseded";
export type RecallPromptRole = RecallMessageRole;

export interface RecallPromptMessage {
  role: RecallPromptRole;
  content: string;
}

export interface RecallMemoryScope {
  tenantId: string;
  userId: string;
  sessionId: string;
}

export interface RecallEnsureScopeInput {
  /** The host application's own ID for the tenant. */
  tenant: string;
  /** The host application's own ID for the user, unique within the tenant. */
  userExternalId: string;
  /** The host application's own ID for the session, unique within the user. */
  sessionExternalId: string;
}

export interface RecallSemanticMemoryScope {
  tenantId: string;
  userId: string;
}

export interface RecallConversation {
  id: string;
  title: string | null;
  startedAt: Date;
}

/** Episodic memory: a dated record of a specific past event, cited to the user message it came from. */
export interface RecallEpisode {
  id: string;
  content: string;
  /** Event date. Null when the event has no clear date. */
  occurredAt: Date | null;
  sourceConversationId: string;
  /** The user message the event came from. */
  sourceMessageId: string;
  /** When the user said it: the source message's time. */
  statedAt: Date;
  createdAt: Date;
}

export interface RecallEventEpisodeInput {
  content: string;
  /** Event date. Null when the event has no clear date. */
  occurredAt: Date | null;
  sourceConversationId: string;
  /** The user message the event came from. Must belong to the scope's user and conversation. */
  sourceMessageId: string;
}

/** A new episode, or the user's already saved episode for the same event (nothing new was saved). */
export type RecallSaveEventResult =
  | { status: "saved"; episode: RecallEpisode }
  | { status: "duplicate"; existingEpisode: RecallEpisode };

/** Decides whether a new event is the same real-world event as one of the user's similar saved episodes. */
export interface RecallEpisodeComparator {
  compare(
    candidate: { content: string; occurredAt: Date | null },
    existingEpisodes: Array<{ id: string; content: string; occurredAt: Date | null }>,
  ): Promise<
    | { action: "same"; existingEpisodeId: string }
    | { action: "different"; existingEpisodeId: null }
    | { action: "uncertain"; existingEpisodeId: null }
  >;
}

export interface RecallRetrievedEpisode {
  episodeId: string;
  content: string;
  occurredAt: Date | null;
  sourceConversationId: string;
  sourceMessageId: string;
  score: number;
}

/** Retrieval settings shared by semantic and episodic memory. */
export interface RecallRetrievalOptions {
  limit?: number;
  /** Minimum similarity score (0–1). */
  scoreThreshold?: number;
}

export type RecallEpisodeRetrievalOptions = RecallRetrievalOptions;

export interface RecallConversationOverview extends RecallConversation {
  /** First user message, or null when the conversation has none. */
  preview: string | null;
  /** Number of user and assistant messages. */
  messageCount: number;
  lastMessageAt: Date | null;
}

export interface RecallConversationMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  sequenceNo: number;
  role: RecallMessageRole;
  content: string;
  createdAt: Date;
}

export interface RecallSyncedMessage {
  role: "user" | "assistant";
  content: string;
  /**
   * When the message was written; defaults to now. Set it to replay a past conversation, so
   * relative dates ("yesterday") resolve against the day it was written. Must not be in the future
   * or earlier than the conversation's latest message (`MessageTimestampError`).
   */
  createdAt?: Date;
}

export interface RecallAppendMessagesResult {
  /** Newly saved messages, in input order. */
  appended: RecallConversationMessage[];
  /** Input messages already in the conversation; `index` is their position in the input. */
  skipped: Array<RecallSyncedMessage & { index: number }>;
}

export interface RecallSaveTurnAndRecallResult extends RecallAppendMessagesResult {
  /** Semantic memories relevant to the newest user message. */
  semanticMemories: RecallRetrievedSemanticMemory[];
  /** Episodes relevant to the newest user message. */
  episodes: RecallRetrievedEpisode[];
}

export interface RecallConversationSummary {
  id: string;
  conversationId: string;
  version: number;
  summaryText: string;
  throughSequenceNo: number;
  createdAt: Date;
}

export interface RecallListMessagesOptions {
  afterSequenceNo?: number;
  throughSequenceNo?: number;
  limit?: number;
}

export interface RecallWorkingMemoryItem {
  id: string;
  content: string;
  tokenCount: number;
  priority: number;
  protected?: boolean;
}

export interface RecallWorkingMemoryOptions {
  tokenBudget: number;
  sessionTtlMs: number;
  keyPrefix?: string;
}

export interface RecallContextCompactionResult {
  messages: RecallPromptMessage[];
  tokenCount: number;
  inputTokenBudget: number;
  compactionPerformed: boolean;
  targetReached: boolean;
  summaryBatches: number;
  summaryVersion?: number;
  summaryThroughSequenceNo?: number;
}

export interface RecallPreparedTurn {
  conversationId: string;
  userMessage: Pick<RecallConversationMessage, "id" | "sequenceNo" | "role" | "content">;
  prompt: RecallContextCompactionResult & {
    semanticMemories: RecallRetrievedSemanticMemory[];
    episodes: RecallRetrievedEpisode[];
  };
}

export type RecallSemanticMemoryOutcome =
  | { status: "success"; result: RecallAutomaticSemanticMemoryResult }
  | { status: "failed"; error: string };

export interface RecallCompletedTurn {
  assistantMessage: RecallConversationMessage;
  semanticMemory: RecallSemanticMemoryOutcome;
}

export interface RecallSemanticMemoryFact {
  id: string;
  content: string;
  category: RecallSemanticMemoryCategory;
  status: RecallSemanticMemoryStatus;
  sourceConversationId: string;
  sourceMessageId: string;
  supersedesMemoryId: string | null;
  /** When the user said it: the source message's time. */
  statedAt: Date;
  /** The last day the fact is true (UTC), or null. After it, the fact is kept but no longer recalled. */
  validUntil: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecallSemanticMemoryFactInput {
  content: string;
  category: RecallSemanticMemoryCategory;
  sourceConversationId: string;
  sourceMessageId: string;
  /** The last day the fact is true (UTC). After it, the fact is kept but no longer recalled. */
  validUntil?: Date | null;
  supersedesMemoryId?: string;
}

export interface RecallRetrievedSemanticMemory {
  semanticMemoryId: string;
  content: string;
  category: RecallSemanticMemoryCategory;
  sourceConversationId: string;
  sourceMessageId: string;
  score: number;
}

export type RecallSemanticFactKind = "fact" | "event" | "task" | "request";

export interface RecallSemanticFactCandidate {
  content: string;
  category: RecallSemanticMemoryCategory;
  /** Only "fact" candidates are saved; events and tasks are dropped until their layers exist. */
  kind: RecallSemanticFactKind;
  /** 0–1: how likely the statement stays true and useful in later conversations. */
  durability: number;
  /** Events only: the date it happened, or null. */
  occurredAt: Date | null;
  /** Facts only: the last day it is true (UTC), when the user gave an end. */
  validUntil?: Date | null;
  sourceMessageId: string;
}

export type RecallSkippedSemanticFactReason =
  | "unsupported_source"
  | "confirmation_only"
  | "invalid_candidate"
  | "duplicate_in_batch"
  | "same_as_existing"
  | "uncertain_comparison"
  | "not_a_fact"
  | "low_durability"
  | "duplicate_episode";

export interface RecallSkippedSemanticFact {
  candidate: RecallSemanticFactCandidate;
  reason: RecallSkippedSemanticFactReason;
  /** For duplicate_episode: the user's already saved episode for the same event. */
  existingEpisodeId?: string;
}

export interface RecallAutomaticSemanticMemoryResult {
  extracted: RecallSemanticFactCandidate[];
  saved: RecallSemanticMemoryFact[];
  /** Event episodes saved from this turn. */
  savedEpisodes: RecallEpisode[];
  skipped: RecallSkippedSemanticFact[];
  supersededMemoryIds: string[];
}

export interface PrepareTurnInput {
  scope: RecallMemoryScope;
  conversationId: string;
  systemPrompt: string;
  userMessage: string;
  /** Retry prompt preparation using the ID from ConversationPromptPreparationError. */
  resumeUserMessageId?: string;
}

export interface CompleteTurnInput {
  scope: RecallMemoryScope;
  preparedTurn: RecallPreparedTurn;
  assistantContent: string;
}

export interface RecallEngineOptions {
  /** PostgreSQL connection string. Defaults to DATABASE_URL. */
  databaseUrl?: string;
  /** Redis connection string. Defaults to REDIS_URL or the local Redis address. */
  redisUrl?: string;
  /** Qdrant address. Defaults to QDRANT_URL or the local Qdrant address. */
  qdrantUrl?: string;
  /** Qdrant collection. Defaults to QDRANT_COLLECTION or semantic_memories. */
  qdrantCollection?: string;
  /** Input context budget for conversation compaction. Defaults to RECALL_CONTEXT_INPUT_TOKEN_BUDGET or 12000. */
  contextInputTokenBudget?: number;
  /** Working-memory token budget. Defaults to RECALL_WORKING_MEMORY_TOKEN_BUDGET or 4000. */
  workingMemoryTokenBudget?: number;
  /** Working-memory session TTL. Defaults to RECALL_WORKING_MEMORY_SESSION_TTL_MS or 1800000. */
  workingMemorySessionTtlMs?: number;
  /** Max facts recalled into each turn's prompt. Defaults to RECALL_SEMANTIC_MEMORY_TOP_K or 5. */
  semanticMemoryTopK?: number;
  /**
   * Minimum relevance score (cosine similarity, 0–1) for a fact to enter the prompt.
   * Defaults to RECALL_SEMANTIC_MEMORY_SCORE_THRESHOLD or 0.5.
   */
  semanticMemoryScoreThreshold?: number;
  /**
   * Minimum durability (0–1) for an extracted fact to be saved.
   * Defaults to RECALL_SEMANTIC_MEMORY_DURABILITY_THRESHOLD or 0.7.
   */
  semanticMemoryDurabilityThreshold?: number;
  /** Qdrant collection for episodes. Defaults to QDRANT_EPISODE_COLLECTION or episodes. */
  qdrantEpisodeCollection?: string;
  /**
   * Minimum durability (0–1) for an extracted event to be saved as an episode.
   * Defaults to RECALL_EPISODIC_MEMORY_EVENT_DURABILITY_THRESHOLD or 0.3.
   */
  episodicMemoryEventDurabilityThreshold?: number;
  /** Max episodes recalled into each turn's prompt. Defaults to RECALL_EPISODIC_MEMORY_TOP_K or 3. */
  episodicMemoryTopK?: number;
  /**
   * Minimum relevance score (0–1) for an episode to enter the prompt.
   * Defaults to RECALL_EPISODIC_MEMORY_SCORE_THRESHOLD or 0.6.
   */
  episodicMemoryScoreThreshold?: number;
  /**
   * Waits before each retry of a message whose extraction failed, in milliseconds; after the last
   * one the message is left alone. Defaults to 1, 2, 4 and 8 minutes. `[]` means no retries.
   */
  extractionRetryDelaysMs?: readonly number[];
  /**
   * Bring your own model for fact extraction (also used by `completeTurn`). Defaults to the engine's
   * LLM extractor, configured by RECALL_LLM_BASE_URL, RECALL_LLM_API_KEY and RECALL_LLM_MODEL.
   */
  semanticFactExtractor?: RecallSemanticFactExtractor;
  /** Bring your own model for comparing a new fact with similar saved ones. Defaults to the engine's LLM (RECALL_LLM_*). */
  semanticFactComparator?: RecallSemanticFactComparator;
  /**
   * Bring your own model for deciding whether a new event repeats one of the user's similar saved
   * episodes. Defaults to the engine's LLM (RECALL_LLM_*).
   */
  episodeComparator?: RecallEpisodeComparator;
}

export interface RecallExtractionMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

export interface RecallExtractionTarget {
  id: string;
  /** When the message was written; its relative dates ("yesterday") resolve against this. */
  writtenAt: Date;
}

/**
 * Turns the target user messages into fact candidates, each citing the target it came from.
 * Messages that aren't targets are reference context only. Candidates citing anything other than
 * a target are skipped as `unsupported_source`.
 */
export interface RecallSemanticFactExtractor {
  extract(input: {
    /** A slice of one conversation, oldest first: the targets plus context around them. */
    messages: RecallExtractionMessage[];
    /** The user messages in `messages` to extract from, in order (one or more). */
    targets: RecallExtractionTarget[];
  }): Promise<RecallSemanticFactCandidate[]>;
}

export type RecallSemanticFactComparison =
  | { action: "same"; existingMemoryId: string }
  | { action: "new"; existingMemoryId: null }
  | { action: "update"; existingMemoryId: string }
  | { action: "uncertain"; existingMemoryId: null };

/** Decides whether a candidate repeats, adds to, or updates one of the similar saved facts. */
export interface RecallSemanticFactComparator {
  compare(
    candidate: { content: string; category: RecallSemanticMemoryCategory },
    existingFacts: Array<{ id: string; content: string; category: RecallSemanticMemoryCategory }>,
  ): Promise<RecallSemanticFactComparison>;
}

export interface RecallPendingExtractionResult {
  /**
   * One entry per batch: pending messages of one conversation (at most EXTRACTION_BATCH_LIMIT),
   * extracted in one model call. `messageIds` are the finished ones; `result` covers the whole batch.
   */
  processed: Array<{ messageIds: string[]; conversationId: string; result: RecallAutomaticSemanticMemoryResult }>;
  /**
   * One entry per failed model call (its whole batch), or per message whose memories weren't all
   * saved. They stay pending, and a run after their wait (`extractionRetryDelaysMs`) retries them
   * one at a time, until they run out of tries.
   */
  failed: Array<{ messageIds: string[]; conversationId: string; error: string }>;
}

export interface RecallExtractionWorkerOptions {
  /** Process only this user. Without it, every user in the database with due pending messages. */
  scope?: RecallSemanticMemoryScope;
  /** Wait after each run finishes, in milliseconds. Defaults to 5 seconds. */
  pollMs?: number;
  /** Receives what each run extracted, and failures. Defaults to stderr. */
  log?: (message: string) => void;
}

export interface RecallExtractionWorker {
  /**
   * Stops polling and waits for the model call in progress to finish and save, up to `timeoutMs`
   * (default 10 seconds). Returns false on timeout. Messages not finished stay pending.
   */
  stop(timeoutMs?: number): Promise<boolean>;
}

export type RecallSemanticMemoryRetrievalOptions = RecallRetrievalOptions;

export interface RecallEngine {
  identities: {
    /**
     * Finds or creates the tenant, user, and session for these external IDs and returns their
     * memory scope. The same inputs always return the same scope, including under concurrent calls.
     */
    ensureScope(input: RecallEnsureScopeInput): Promise<RecallMemoryScope>;
  };
  conversations: {
    create(scope: RecallMemoryScope, title?: string): Promise<RecallConversation>;
    /** The scope's conversations, most recent activity first. */
    list(scope: RecallMemoryScope): Promise<RecallConversationOverview[]>;
    prepareTurn(input: PrepareTurnInput): Promise<RecallPreparedTurn>;
    /**
     * Saves the reply, then extracts memories from the user's message. If extraction fails, the turn
     * still completes with `semanticMemory.status` "failed", and the message is left pending for
     * the extraction worker or `processPendingExtractions` to retry.
     */
    completeTurn(input: CompleteTurnInput): Promise<RecallCompletedTurn>;
    /**
     * Saves messages from a client that runs its own model, in order, with no model call. Skips any
     * message whose role and content already appear in the conversation, so re-sending is harmless.
     * Known limit: a short reply repeated word for word later ("yes", "thanks") is skipped too.
     * Throws `MessageTimestampError` and saves nothing when a saved message's `createdAt` is in the
     * future or earlier than the message before it.
     */
    appendMessages(
      scope: RecallMemoryScope,
      conversationId: string,
      messages: RecallSyncedMessage[],
    ): Promise<RecallAppendMessagesResult>;
    /**
     * Save turn and recall: `appendMessages` (user messages saved as pending extraction), then the
     * semantic memories and episodes relevant to the newest user message (same retrieval settings
     * as `prepareTurn`). Makes no model call and does not extract; call `processPendingExtractions`
     * for that. The last message must be from the user; otherwise it throws and saves nothing.
     */
    saveTurnAndRecall(
      scope: RecallMemoryScope,
      conversationId: string,
      messages: RecallSyncedMessage[],
    ): Promise<RecallSaveTurnAndRecallResult>;
    listMessages(
      scope: RecallMemoryScope,
      conversationId: string,
      options?: RecallListMessagesOptions,
    ): Promise<RecallConversationMessage[]>;
    /** One message by ID, or null when it is missing or outside the scope and conversation. */
    getMessage(
      scope: RecallMemoryScope,
      conversationId: string,
      messageId: string,
    ): Promise<RecallConversationMessage | null>;
    getLatestSummary(
      scope: RecallMemoryScope,
      conversationId: string,
    ): Promise<RecallConversationSummary | null>;
    listSummaryVersions(
      scope: RecallMemoryScope,
      conversationId: string,
    ): Promise<RecallConversationSummary[]>;
  };
  workingMemory: {
    addItem(scope: RecallMemoryScope, item: RecallWorkingMemoryItem): Promise<{
      accepted: boolean;
      evicted: string[];
      tokenUsage: number;
    }>;
    getItems(scope: RecallMemoryScope): Promise<RecallWorkingMemoryItem[]>;
    getTokenUsage(scope: RecallMemoryScope): Promise<number>;
    clearSession(scope: RecallMemoryScope): Promise<void>;
  };
  semanticMemory: {
    retrieve(
      scope: RecallSemanticMemoryScope,
      queryText: string,
      options?: RecallSemanticMemoryRetrievalOptions,
    ): Promise<RecallRetrievedSemanticMemory[]>;
    getById(scope: RecallSemanticMemoryScope, memoryId: string): Promise<RecallSemanticMemoryFact | null>;
    /**
     * The user's active facts that are still valid, of every category, most recent first. `limit` defaults to 20
     * (max 100). For host-built prompts that should always know who the user is.
     */
    listProfile(scope: RecallSemanticMemoryScope, options?: { limit?: number }): Promise<RecallSemanticMemoryFact[]>;
    saveFact(
      input: RecallSemanticMemoryFactInput & { scope: RecallSemanticMemoryScope },
    ): Promise<RecallSemanticMemoryFact>;
    extractAndSave(
      scope: RecallSemanticMemoryScope,
      sourceConversationId: string,
      messages: Array<{ id: string; role: "user" | "assistant"; content: string }>,
    ): Promise<RecallAutomaticSemanticMemoryResult>;
    /**
     * Extracts the user's pending extractions that are due: user messages in any of the user's
     * sessions that were saved by `appendMessages`, or whose extraction failed in `completeTurn`. Same rules as `completeTurn`, but a conversation's
     * pending messages are extracted in batches (at most EXTRACTION_BATCH_LIMIT per model call), each memory citing its
     * own message. Relative dates resolve against when each message was saved. Each message is
     * claimed first, so overlapping runs don't extract it twice. A failed message stays pending and is
     * retried by a later run, once its wait (`extractionRetryDelaysMs`) is over. With nothing due it
     * does nothing.
     */
    processPendingExtractions(scope: RecallSemanticMemoryScope): Promise<RecallPendingExtractionResult>;
  };
  episodicMemory: {
    retrieve(
      scope: RecallSemanticMemoryScope,
      queryText: string,
      options?: RecallEpisodeRetrievalOptions,
    ): Promise<RecallRetrievedEpisode[]>;
    /** The user's episodes, most recent first. */
    list(scope: RecallSemanticMemoryScope, options?: { limit?: number }): Promise<RecallEpisode[]>;
    /**
     * Saves an event episode cited to a user message, unless the user already has an episode for
     * the same event (from any message): then nothing is saved and the existing episode is returned.
     * Similar episodes dated within 3 days (or both undated) are checked by the episode comparator.
     */
    saveEvent(
      input: RecallEventEpisodeInput & { scope: RecallSemanticMemoryScope },
    ): Promise<RecallSaveEventResult>;
  };
  /**
   * Starts a background worker that runs `processPendingExtractions` at once, then again `pollMs`
   * after each run finishes. It picks up new pending messages and retries failed ones once due.
   * Off unless you call this. Needs a process that keeps running (not a serverless function), and
   * keeps it running until stopped. Several workers, in one process or many, can run together: each
   * message is claimed first.
   */
  startExtractionWorker(options?: RecallExtractionWorkerOptions): RecallExtractionWorker;
  /** Stops any extraction workers (waiting up to 10 seconds for them), then disconnects. */
  close(): Promise<void>;
}
