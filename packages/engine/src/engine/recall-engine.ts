import "dotenv/config";
import { readOptions } from "./options.js";
import { ConversationPromptBuilder } from "../turn/prompt-builder.js";
import {
  ConversationContextCompactor,
  type ContextCompactionResult,
} from "../transcript/compaction.js";
import {
  ConversationTurnMemoryService,
  type PreparedConversationTurn,
  type SemanticMemoryTurnExtractor,
} from "../turn/conversation-turn.js";
import { SaveTurnAndRecall } from "../turn/save-turn-and-recall.js";
import { PendingExtractions } from "../extraction/pending-extractions.js";
import { ExtractionWorker } from "../extraction/extraction-worker.js";
import { assertMemoryScope } from "../memory-index/memory-scope.js";
import {
  Transcript,
  type ConversationScope,
} from "../transcript/transcript.js";
import { createPostgresClient } from "../infrastructure/postgres-client.js";
import { connectRedis } from "../infrastructure/redis-client.js";
import {
  AutomaticSemanticMemoryService,
  type AutomaticSemanticMemoryResult,
} from "../extraction/extraction-service.js";
import { LlmSemanticFactComparator, type SemanticFactComparator } from "../semantic-memory/fact-comparator.js";
import { LlmSemanticFactExtractor } from "../extraction/extractor.js";
import type { SemanticFactExtractor } from "../extraction/extraction-service.js";
import { SemanticMemory, type SemanticMemoryRecord } from "../semantic-memory/semantic-memory.js";
import { ConversationSummaryService, type SummaryGenerationInput, type SummaryGenerator } from "../transcript/summary-service.js";
import { LlmSummaryGenerator } from "../transcript/llm-summary-generator.js";
import { RedisWorkingMemory } from "../working-memory/working-memory.js";
import { EpisodicMemory, type EpisodeRecord } from "../episodic-memory/episodic-memory.js";
import { LlmEpisodeComparator } from "../episodic-memory/episode-comparator.js";
import { FastEmbedTextEmbedder, QdrantVectorIndex } from "../memory-index/vector-index.js";
import { Identities } from "../identity/identities.js";
import type {
  RecallContextCompactionResult,
  RecallAutomaticSemanticMemoryResult,
  RecallCompletedTurn,
  RecallConversation,
  RecallEpisode,
  RecallRetrievedEpisode,
  RecallSaveEventResult,
  RecallConversationOverview,
  RecallAppendMessagesResult,
  RecallExtractionWorker,
  RecallPendingExtractionResult,
  RecallSaveTurnAndRecallResult,
  RecallConversationMessage,
  RecallConversationSummary,
  RecallEngine,
  RecallEngineOptions,
  RecallListMessagesOptions,
  RecallMemoryScope,
  RecallPreparedTurn,
  RecallRetrievedSemanticMemory,
  RecallSemanticMemoryFact,
  RecallSemanticMemoryFactInput,
  RecallSemanticMemoryScope,
  RecallWorkingMemoryItem,
} from "./types.js";

const DEFAULT_FACT_COLLECTION = "semantic_memories";
const DEFAULT_EPISODE_COLLECTION = "episodes";
const CLIENT_NAME = "recall-engine";

export class RecallEngineConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RecallEngineConnectionError";
  }
}

/** Connects all memory stores and returns the supported consumer-facing API. */
export async function connectRecallEngine(options: RecallEngineOptions = {}): Promise<RecallEngine> {
  const config = readOptions(options);
  const prisma = createPostgresClient(options.databaseUrl, CLIENT_NAME);
  let redis: Awaited<ReturnType<typeof connectRedis>> | undefined;

  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    redis = await connectRedis(options.redisUrl, CLIENT_NAME);

    const transcript = new Transcript(prisma, config.extractionRetryDelaysMs);
    const embedder = new FastEmbedTextEmbedder();
    const qdrantUrl = options.qdrantUrl ?? process.env.QDRANT_URL;
    const factIndex = new QdrantVectorIndex({
      ...(qdrantUrl ? { url: qdrantUrl } : {}),
      collectionName: options.qdrantCollection ?? process.env.QDRANT_COLLECTION ?? DEFAULT_FACT_COLLECTION,
      payloadFields: ["tenantId", "userId", "status"],
      embedder,
    });
    await factIndex.checkConnection();
    const semanticMemory = new SemanticMemory(prisma, factIndex);
    const episodicMemory = new EpisodicMemory(prisma, new QdrantVectorIndex({
      ...(qdrantUrl ? { url: qdrantUrl } : {}),
      collectionName: options.qdrantEpisodeCollection
        ?? process.env.QDRANT_EPISODE_COLLECTION
        ?? DEFAULT_EPISODE_COLLECTION,
      payloadFields: ["tenantId", "userId", "type"],
      embedder,
    }), options.episodeComparator ?? new LlmEpisodeComparator());

    const automaticMemory = new LazyAutomaticSemanticMemoryService(
      semanticMemory,
      config.semanticDurabilityThreshold,
      episodicMemory,
      config.eventDurabilityThreshold,
      options.semanticFactExtractor,
      options.semanticFactComparator,
    );
    const pendingExtractions = new PendingExtractions(transcript, automaticMemory);
    const summaryService = new ConversationSummaryService(
      transcript,
      new LazySummaryGenerator(),
    );
    const compactor = new ConversationContextCompactor(
      transcript,
      summaryService,
      { inputTokenBudget: config.contextInputTokenBudget },
    );
    const promptBuilder = new ConversationPromptBuilder(
      compactor,
      semanticMemory,
      config.semanticRetrieval,
      episodicMemory,
      config.episodeRetrieval,
    );
    const saveTurnAndRecall = new SaveTurnAndRecall(
      transcript,
      semanticMemory,
      config.semanticRetrieval,
      episodicMemory,
      config.episodeRetrieval,
    );
    const turnService = new ConversationTurnMemoryService(transcript, promptBuilder, automaticMemory);
    const workingMemory = new RedisWorkingMemory(redis, config.workingMemory);

    return createPublicEngine({
      identities: new Identities(prisma),
      transcript,
      turnService,
      saveTurnAndRecall,
      workingMemory,
      semanticMemory,
      automaticMemory,
      pendingExtractions,
      episodicMemory,
      close: () => closeClients(prisma, redis),
    });
  } catch (error) {
    await closeClients(prisma, redis).catch(() => undefined);
    throw new RecallEngineConnectionError(
      "Unable to connect Recall Engine to PostgreSQL, Redis, or Qdrant",
      { cause: error },
    );
  }
}

interface EngineDependencies {
  identities: Identities;
  transcript: Transcript;
  turnService: ConversationTurnMemoryService;
  saveTurnAndRecall: SaveTurnAndRecall;
  workingMemory: RedisWorkingMemory;
  semanticMemory: SemanticMemory;
  automaticMemory: LazyAutomaticSemanticMemoryService;
  pendingExtractions: PendingExtractions;
  episodicMemory: EpisodicMemory;
  close: () => Promise<void>;
}

function createPublicEngine(dependencies: EngineDependencies): RecallEngine {
  let closePromise: Promise<void> | undefined;
  /** Not yet told to stop. */
  const workers = new Set<ExtractionWorker>();

  return {
    identities: {
      ensureScope(input) {
        return dependencies.identities.ensureScope(input);
      },
    },
    conversations: {
      async create(scope, title): Promise<RecallConversation> {
        return dependencies.transcript.createConversation(scope, title);
      },
      async list(scope): Promise<RecallConversationOverview[]> {
        return dependencies.transcript.listConversations(scope);
      },
      async prepareTurn(input): Promise<RecallPreparedTurn> {
        const prepared = await dependencies.turnService.prepareTurn(
          input.scope,
          input.conversationId,
          input.systemPrompt,
          input.userMessage,
          input.resumeUserMessageId,
        );
        return toPublicPreparedTurn(prepared);
      },
      async completeTurn(input): Promise<RecallCompletedTurn> {
        const result = await dependencies.turnService.completeTurn(
          input.scope,
          input.preparedTurn,
          input.assistantContent,
        );
        return {
          assistantMessage: toPublicMessage(result.assistantMessage),
          semanticMemory: result.semanticMemory.status === "failed"
            ? result.semanticMemory
            : {
                status: "success",
                result: toPublicAutomaticResult(result.semanticMemory.result),
              },
        };
      },
      async appendMessages(scope, conversationId, messages): Promise<RecallAppendMessagesResult> {
        const result = await dependencies.transcript.appendMessages(scope, conversationId, messages);
        return { appended: result.appended.map(toPublicMessage), skipped: result.skipped };
      },
      async saveTurnAndRecall(scope, conversationId, messages): Promise<RecallSaveTurnAndRecallResult> {
        const result = await dependencies.saveTurnAndRecall.run(scope, conversationId, messages);
        return {
          appended: result.appended.map(toPublicMessage),
          skipped: result.skipped,
          semanticMemories: result.semanticMemories,
          episodes: result.episodes,
        };
      },
      async listMessages(scope, conversationId, options): Promise<RecallConversationMessage[]> {
        return (await dependencies.transcript.listMessages(
          scope,
          conversationId,
          options,
        )).map(toPublicMessage);
      },
      async getMessage(scope, conversationId, messageId): Promise<RecallConversationMessage | null> {
        const message = await dependencies.transcript.getMessageById(scope, conversationId, messageId);
        return message ? toPublicMessage(message) : null;
      },
      async getLatestSummary(scope, conversationId): Promise<RecallConversationSummary | null> {
        const summary = await dependencies.transcript.getLatestSummary(scope, conversationId);
        return summary ? toPublicSummary(summary) : null;
      },
      async listSummaryVersions(scope, conversationId): Promise<RecallConversationSummary[]> {
        return (await dependencies.transcript.listSummaryVersions(scope, conversationId)).map(toPublicSummary);
      },
    },
    workingMemory: {
      addItem(scope: RecallMemoryScope, item: RecallWorkingMemoryItem) {
        return dependencies.workingMemory.addItem(scope, item);
      },
      getItems(scope: RecallMemoryScope) {
        return dependencies.workingMemory.getItems(scope);
      },
      getTokenUsage(scope: RecallMemoryScope) {
        return dependencies.workingMemory.getTokenUsage(scope);
      },
      clearSession(scope: RecallMemoryScope) {
        return dependencies.workingMemory.clearSession(scope);
      },
    },
    semanticMemory: {
      async retrieve(scope: RecallSemanticMemoryScope, queryText: string, options): Promise<RecallRetrievedSemanticMemory[]> {
        return dependencies.semanticMemory.retrieve(scope, queryText, options);
      },
      async getById(scope: RecallSemanticMemoryScope, memoryId: string): Promise<RecallSemanticMemoryFact | null> {
        const fact = await dependencies.semanticMemory.getById(scope, memoryId);
        return fact ? toPublicFact(fact) : null;
      },
      async listProfile(scope, options): Promise<RecallSemanticMemoryFact[]> {
        return (await dependencies.semanticMemory.listProfile(scope, options)).map(toPublicFact);
      },
      async saveFact(
        input: RecallSemanticMemoryFactInput & { scope: RecallSemanticMemoryScope },
      ): Promise<RecallSemanticMemoryFact> {
        const { scope, ...factInput } = input;
        return toPublicFact(await dependencies.semanticMemory.save(scope, factInput));
      },
      async extractAndSave(scope, sourceConversationId, messages): Promise<RecallAutomaticSemanticMemoryResult> {
        return toPublicAutomaticResult(
          await dependencies.automaticMemory.extractAndSave(scope, sourceConversationId, messages),
        );
      },
      async processPendingExtractions(scope): Promise<RecallPendingExtractionResult> {
        const result = await dependencies.pendingExtractions.process(scope);
        return {
          processed: result.processed.map(({ messageIds, conversationId, result: extraction }) => ({
            messageIds,
            conversationId,
            result: toPublicAutomaticResult(extraction),
          })),
          failed: result.failed,
        };
      },
    },
    episodicMemory: {
      async retrieve(scope, queryText, options): Promise<RecallRetrievedEpisode[]> {
        return dependencies.episodicMemory.retrieve(scope, queryText, options);
      },
      async list(scope, options): Promise<RecallEpisode[]> {
        return (await dependencies.episodicMemory.list(scope, options)).map(toPublicEpisode);
      },
      async saveEvent(input): Promise<RecallSaveEventResult> {
        const { scope, ...episodeInput } = input;
        const result = await dependencies.episodicMemory.saveEvent(scope, episodeInput);
        return result.status === "saved"
          ? { status: "saved", episode: toPublicEpisode(result.episode) }
          : { status: "duplicate", existingEpisode: toPublicEpisode(result.existingEpisode) };
      },
    },
    startExtractionWorker({ scope, pollMs, log } = {}): RecallExtractionWorker {
      if (closePromise) throw new Error("The engine is closed");
      if (scope) assertMemoryScope(scope);
      const users = scope && [{ tenantId: scope.tenantId, userId: scope.userId }];
      const worker = new ExtractionWorker({
        listUsers: async () => users ?? dependencies.transcript.listUsersDueForExtraction(),
        process: (user, signal) => dependencies.pendingExtractions.process(user, signal),
      }, { ...(pollMs === undefined ? {} : { pollMs }), ...(log ? { log } : {}) });
      workers.add(worker);
      return {
        stop(timeoutMs) {
          workers.delete(worker);
          return worker.stop(timeoutMs);
        },
      };
    },
    close() {
      closePromise ??= Promise.all([...workers].map((worker) => worker.stop())).then(() => dependencies.close());
      return closePromise;
    },
  };
}

class LazySummaryGenerator implements SummaryGenerator {
  private generator?: LlmSummaryGenerator;

  generate(input: SummaryGenerationInput): Promise<string> {
    this.generator ??= new LlmSummaryGenerator();
    return this.generator.generate(input);
  }
}

class LazyAutomaticSemanticMemoryService implements SemanticMemoryTurnExtractor {
  private service?: AutomaticSemanticMemoryService;

  constructor(
    private readonly facts: SemanticMemory,
    private readonly durabilityThreshold: number,
    private readonly episodes: EpisodicMemory,
    private readonly eventDurabilityThreshold: number,
    private readonly extractor?: SemanticFactExtractor,
    private readonly comparator?: SemanticFactComparator,
  ) {}

  extractAndSave(
    scope: RecallSemanticMemoryScope,
    sourceConversationId: string,
    messages: Parameters<SemanticMemoryTurnExtractor["extractAndSave"]>[2],
    options?: Parameters<SemanticMemoryTurnExtractor["extractAndSave"]>[3],
  ): Promise<AutomaticSemanticMemoryResult> {
    this.service ??= new AutomaticSemanticMemoryService(
      this.extractor ?? new LlmSemanticFactExtractor(),
      this.facts,
      this.comparator ?? new LlmSemanticFactComparator(),
      {
        durabilityThreshold: this.durabilityThreshold,
        episodes: this.episodes,
        eventDurabilityThreshold: this.eventDurabilityThreshold,
      },
    );
    return this.service.extractAndSave(scope, sourceConversationId, messages, options);
  }
}

async function closeClients(
  prisma: ReturnType<typeof createPostgresClient>,
  redis?: Awaited<ReturnType<typeof connectRedis>>,
): Promise<void> {
  const errors: unknown[] = [];
  if (redis) {
    try {
      if (redis.isOpen) await redis.quit();
      else redis.destroy();
    } catch (error) {
      redis.destroy();
      errors.push(error);
    }
  }
  try {
    await prisma.$disconnect();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) throw new AggregateError(errors, "Failed to close one or more Recall Engine clients");
}

function toPublicPreparedTurn(prepared: PreparedConversationTurn): RecallPreparedTurn {
  return {
    conversationId: prepared.conversationId,
    userMessage: {
      id: prepared.userMessage.id,
      sequenceNo: prepared.userMessage.sequenceNo,
      role: prepared.userMessage.role,
      content: prepared.userMessage.content,
    },
    prompt: {
      ...toPublicCompactionResult(prepared.prompt),
      semanticMemories: prepared.prompt.semanticMemories,
      episodes: prepared.prompt.episodes,
    },
  };
}

function toPublicCompactionResult(result: ContextCompactionResult): RecallContextCompactionResult {
  return {
    messages: result.messages.map(({ role, content }) => ({ role, content })),
    tokenCount: result.tokenCount,
    inputTokenBudget: result.inputTokenBudget,
    compactionPerformed: result.compactionPerformed,
    targetReached: result.targetReached,
    summaryBatches: result.summaryBatches,
    ...(result.summaryVersion === undefined ? {} : { summaryVersion: result.summaryVersion }),
    ...(result.summaryThroughSequenceNo === undefined
      ? {}
      : { summaryThroughSequenceNo: result.summaryThroughSequenceNo }),
  };
}

function toPublicMessage(message: Awaited<ReturnType<Transcript["appendMessage"]>>): RecallConversationMessage {
  return {
    id: message.id,
    tenantId: message.tenantId,
    conversationId: message.conversationId,
    sequenceNo: message.sequenceNo,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
  };
}

function toPublicSummary(summary: Awaited<ReturnType<Transcript["getLatestSummary"]>> & {}): RecallConversationSummary {
  return {
    id: summary.id,
    conversationId: summary.conversationId,
    version: summary.version,
    summaryText: summary.summaryText,
    throughSequenceNo: summary.throughSequenceNo,
    createdAt: summary.createdAt,
  };
}

function toPublicFact(fact: SemanticMemoryRecord): RecallSemanticMemoryFact {
  return {
    id: fact.id,
    content: fact.content,
    category: fact.category,
    status: fact.status,
    sourceConversationId: fact.sourceConversationId,
    sourceMessageId: fact.sourceMessageId,
    supersedesMemoryId: fact.supersedesMemoryId,
    statedAt: fact.statedAt,
    validUntil: fact.validUntil,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
  };
}

function toPublicAutomaticResult(result: AutomaticSemanticMemoryResult): RecallAutomaticSemanticMemoryResult {
  return {
    extracted: result.extracted,
    saved: result.saved.map(toPublicFact),
    savedEpisodes: result.savedEpisodes.map(toPublicEpisode),
    skipped: result.skipped,
    supersededMemoryIds: result.supersededMemoryIds,
  };
}

function toPublicEpisode(episode: EpisodeRecord): RecallEpisode {
  return {
    id: episode.id,
    content: episode.content,
    occurredAt: episode.occurredAt,
    sourceConversationId: episode.sourceConversationId,
    sourceMessageId: episode.sourceMessageId,
    statedAt: episode.statedAt,
    createdAt: episode.createdAt,
  };
}
