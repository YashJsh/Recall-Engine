import type { PrismaClient } from "../generated/prisma/client.js";
import { MessageRole, type MessageRole as MessageRoleType } from "../generated/prisma/enums.js";
import { isUuid, type MemoryScope } from "../memory-index/memory-scope.js";

export interface ConversationScope {
  tenantId: string;
  userId: string;
  sessionId: string;
}

export interface AppendMessageInput {
  role: MessageRoleType;
  content: string;
}

/** A user or assistant message sent by a client that runs its own model (e.g. an MCP agent). */
export interface SyncedMessageInput {
  role: typeof MessageRole.user | typeof MessageRole.assistant;
  content: string;
  /** When the message was written. Defaults to now; set it to replay a past conversation. */
  createdAt?: Date;
}

/** An input message that was already in the conversation; `index` is its position in the input. */
export type SkippedMessage = SyncedMessageInput & { index: number };

export class ConversationNotFoundError extends Error {
  constructor() {
    super("The conversation is missing or outside the scope");
    this.name = "ConversationNotFoundError";
  }
}

export interface PendingExtractionMessage {
  id: string;
  conversationId: string;
  sequenceNo: number;
  content: string;
  createdAt: Date;
  /** Tries before this one. */
  extractionAttempts: number;
}

/** One run's hold on a message while it extracts it. */
export interface ExtractionClaim {
  messageId: string;
  /** Also tells this claim apart from a later one, if this one runs out. */
  claimedUntil: Date;
  /** Which try this is, from 1. */
  attempt: number;
}

export interface ListMessagesOptions {
  afterSequenceNo?: number;
  throughSequenceNo?: number;
  limit?: number;
}

export interface ConversationOverview {
  id: string;
  title: string | null;
  startedAt: Date;
  /** First user message, or null when the conversation has none. */
  preview: string | null;
  /** Number of user and assistant messages. */
  messageCount: number;
  lastMessageAt: Date | null;
}

export interface SaveSummaryInput {
  summaryText: string;
  throughSequenceNo: number;
}

/** A message's `createdAt` is invalid, in the future, or earlier than a message before it. */
export class MessageTimestampError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageTimestampError";
  }
}

export class SummaryCheckpointError extends Error {
  constructor() {
    super("The conversation summary checkpoint is stale or beyond the available messages");
    this.name = "SummaryCheckpointError";
  }
}

export class ConversationTurnOrderError extends Error {
  constructor() {
    super("The conversation has advanced since this user turn was prepared");
    this.name = "ConversationTurnOrderError";
  }
}

const DEFAULT_PAGE_SIZE = 50;
/** How far in the future a `createdAt` may be, to tolerate clock skew between client and server. */
const CREATED_AT_FUTURE_TOLERANCE_MS = 60_000;
const MAX_PAGE_SIZE = 200;
/** Long enough for one batch's model calls; a run that dies frees its claims after this. */
const EXTRACTION_CLAIM_MS = 2 * 60 * 1000;
/** Waits before each retry of a failed extraction: 1, 2, 4 and 8 minutes. */
export const DEFAULT_EXTRACTION_RETRY_DELAYS_MS: readonly number[] = [1, 2, 4, 8].map((minutes) => minutes * 60_000);

/** Durable conversation and exact-message history, scoped to one tenant/user/session. */
export class Transcript {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly extractionRetryDelaysMs: readonly number[] = DEFAULT_EXTRACTION_RETRY_DELAYS_MS,
  ) {}

  createConversation(scope: ConversationScope, title?: string) {
    this.validateScope(scope);
    return this.prisma.conversation.create({
      data: { ...scope, title },
      select: { id: true, title: true, startedAt: true },
    });
  }

  appendMessage(
    scope: ConversationScope,
    conversationId: string,
    message: AppendMessageInput,
  ) {
    this.validateScope(scope);
    if (!message.content) throw new Error("message.content must not be empty");

    return this.prisma.$transaction(async (transaction) => {
      const conversation = await transaction.conversation.update({
        where: {
          tenantId_id: { tenantId: scope.tenantId, id: conversationId },
          userId: scope.userId,
          sessionId: scope.sessionId,
        },
        data: { nextSequenceNo: { increment: 1 } },
        select: { nextSequenceNo: true },
      });

      return transaction.conversationMessage.create({
        data: {
          tenantId: scope.tenantId,
          conversationId,
          sequenceNo: conversation.nextSequenceNo,
          role: message.role,
          content: message.content,
        },
      });
    });
  }

  /**
   * Appends user and assistant messages in order, with no model call. A message is skipped when the
   * conversation already has one with the same role and content (or an earlier input message does),
   * so clients can safely re-send recent history. Known limit: a short reply repeated word for word
   * later ("yes", "thanks") is skipped too. The conversation row is locked first, so concurrent
   * calls can't both append the same message.
   *
   * A message's optional `createdAt` is saved as its time (default now). Appended messages' times
   * must not go back: not before the conversation's latest message, nor before an earlier appended
   * message in the call, and none may be in the future. Otherwise it throws and saves nothing.
   */
  async appendMessages(
    scope: ConversationScope,
    conversationId: string,
    messages: SyncedMessageInput[],
  ) {
    this.validateScope(scope);
    for (const message of messages) {
      if (message.role !== MessageRole.user && message.role !== MessageRole.assistant) {
        throw new Error("message.role must be user or assistant");
      }
      if (!message.content.trim()) throw new Error("message.content must not be empty");
    }
    const now = new Date();
    messages.forEach(({ createdAt }, index) => {
      if (createdAt === undefined) return;
      if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) {
        throw new MessageTimestampError(`messages[${index}].createdAt must be a valid Date`);
      }
      if (createdAt.getTime() > now.getTime() + CREATED_AT_FUTURE_TOLERANCE_MS) {
        throw new MessageTimestampError(`messages[${index}].createdAt is in the future`);
      }
    });
    if (!isUuid(conversationId)) throw new ConversationNotFoundError();

    return this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ nextSequenceNo: number }>>`
        SELECT "nextSequenceNo" FROM "Conversation"
        WHERE "tenantId" = ${scope.tenantId}::uuid AND "id" = ${conversationId}::uuid
          AND "userId" = ${scope.userId}::uuid AND "sessionId" = ${scope.sessionId}::uuid
        FOR UPDATE
      `;
      const conversation = locked[0];
      if (!conversation) throw new ConversationNotFoundError();

      const existing = await transaction.conversationMessage.findMany({
        where: {
          tenantId: scope.tenantId,
          conversationId,
          content: { in: [...new Set(messages.map((message) => message.content))] },
        },
        select: { role: true, content: true },
      });
      const seen = new Set(existing.map((message) => messageKey(message)));
      const toAppend: Array<SyncedMessageInput & { index: number }> = [];
      const skipped: SkippedMessage[] = [];
      messages.forEach((message, index) => {
        const key = messageKey(message);
        if (seen.has(key)) {
          skipped.push({ index, role: message.role, content: message.content });
        } else {
          seen.add(key);
          toAppend.push({ index, role: message.role, content: message.content, createdAt: message.createdAt });
        }
      });
      if (toAppend.length === 0) return { appended: [], skipped };

      if (toAppend.some(({ createdAt }) => createdAt !== undefined)) {
        const latest = await transaction.conversationMessage.aggregate({
          where: { tenantId: scope.tenantId, conversationId },
          _max: { createdAt: true },
        });
        let previous = latest._max.createdAt;
        for (const { index, createdAt } of toAppend) {
          // A message without createdAt is saved as now, which is never earlier than a past message.
          const at = createdAt ?? now;
          if (previous && at < previous) {
            throw new MessageTimestampError(
              `messages[${index}].createdAt (${at.toISOString()}) is earlier than the message before it (${previous.toISOString()})`,
            );
          }
          previous = at;
        }
      }

      await transaction.conversation.update({
        where: { tenantId_id: { tenantId: scope.tenantId, id: conversationId } },
        data: { nextSequenceNo: { increment: toAppend.length } },
      });
      const appended = await transaction.conversationMessage.createManyAndReturn({
        data: toAppend.map((message, offset) => ({
          tenantId: scope.tenantId,
          conversationId,
          sequenceNo: conversation.nextSequenceNo + offset + 1,
          role: message.role,
          content: message.content,
          ...(message.createdAt ? { createdAt: message.createdAt } : {}),
          pendingExtraction: message.role === MessageRole.user,
        })),
      });
      appended.sort((a, b) => a.sequenceNo - b.sequenceNo);
      return { appended, skipped };
    });
  }

  /**
   * Saves the reply to `userMessage` and, in the same transaction, marks that message pending
   * extraction and claims it for the caller. So a turn is never saved without its extraction owed,
   * and no other run can take the message while the caller extracts it.
   */
  appendAssistantReplyAfter(
    scope: ConversationScope,
    conversationId: string,
    userMessage: { id: string; sequenceNo: number },
    content: string,
  ) {
    this.validateScope(scope);
    const previousSequenceNo = userMessage.sequenceNo;
    if (!Number.isInteger(previousSequenceNo) || previousSequenceNo < 1) {
      throw new Error("userMessage.sequenceNo must be a positive integer");
    }
    if (!content.trim()) throw new Error("message.content must not be empty");

    return this.prisma.$transaction(async (transaction) => {
      const advanced = await transaction.conversation.updateMany({
        where: {
          tenantId: scope.tenantId,
          id: conversationId,
          userId: scope.userId,
          sessionId: scope.sessionId,
          nextSequenceNo: previousSequenceNo,
        },
        data: { nextSequenceNo: { increment: 1 } },
      });
      if (advanced.count !== 1) throw new ConversationTurnOrderError();

      const claimedUntil = new Date(Date.now() + EXTRACTION_CLAIM_MS);
      await transaction.conversationMessage.update({
        where: { tenantId_conversationId_id: { tenantId: scope.tenantId, conversationId, id: userMessage.id } },
        data: { pendingExtraction: true, extractionClaimedUntil: claimedUntil, extractionAttempts: 1, nextExtractionAt: null },
      });
      const assistantMessage = await transaction.conversationMessage.create({
        data: {
          tenantId: scope.tenantId,
          conversationId,
          sequenceNo: previousSequenceNo + 1,
          role: MessageRole.assistant,
          content,
        },
      });
      const extractionClaim: ExtractionClaim = { messageId: userMessage.id, claimedUntil, attempt: 1 };
      return { assistantMessage, extractionClaim };
    });
  }

  /**
   * Lists the scope's conversations, most recent activity first. `messageCount` and `preview`
   * cover only user/assistant messages; empty conversations sort by their start time.
   */
  async listConversations(scope: ConversationScope): Promise<ConversationOverview[]> {
    this.validateScope(scope);
    const visibleRoles = { role: { in: [MessageRole.user, MessageRole.assistant] } };
    const conversations = await this.prisma.conversation.findMany({
      where: { tenantId: scope.tenantId, userId: scope.userId, sessionId: scope.sessionId },
      select: {
        id: true,
        title: true,
        startedAt: true,
        _count: { select: { messages: { where: visibleRoles } } },
        messages: {
          where: { role: MessageRole.user },
          orderBy: { sequenceNo: "asc" },
          take: 1,
          select: { content: true },
        },
      },
    });
    const lastActivity = await this.prisma.conversationMessage.groupBy({
      by: ["conversationId"],
      where: { tenantId: scope.tenantId, conversationId: { in: conversations.map(({ id }) => id) } },
      _max: { createdAt: true },
    });
    const lastMessageAt = new Map(lastActivity.map((row) => [row.conversationId, row._max.createdAt]));

    return conversations
      .map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        startedAt: conversation.startedAt,
        preview: conversation.messages[0]?.content ?? null,
        messageCount: conversation._count.messages,
        lastMessageAt: lastMessageAt.get(conversation.id) ?? null,
      }))
      .sort((a, b) => (b.lastMessageAt ?? b.startedAt).getTime() - (a.lastMessageAt ?? a.startedAt).getTime());
  }

  listMessages(
    scope: ConversationScope,
    conversationId: string,
    options: ListMessagesOptions = {},
  ) {
    this.validateScope(scope);
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw new Error(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    if (options.afterSequenceNo !== undefined
      && (!Number.isInteger(options.afterSequenceNo) || options.afterSequenceNo < 0)) {
      throw new Error("afterSequenceNo must be a non-negative integer");
    }
    if (options.throughSequenceNo !== undefined
      && (!Number.isInteger(options.throughSequenceNo) || options.throughSequenceNo < 1)) {
      throw new Error("throughSequenceNo must be a positive integer");
    }

    const sequenceNo: { gt?: number; lte?: number } = {};
    if (options.afterSequenceNo !== undefined) sequenceNo.gt = options.afterSequenceNo;
    if (options.throughSequenceNo !== undefined) sequenceNo.lte = options.throughSequenceNo;

    return this.prisma.conversationMessage.findMany({
      where: {
        tenantId: scope.tenantId,
        conversationId,
        ...(Object.keys(sequenceNo).length > 0 ? { sequenceNo } : {}),
        conversation: {
          is: {
            tenantId: scope.tenantId,
            userId: scope.userId,
            sessionId: scope.sessionId,
          },
        },
      },
      orderBy: { sequenceNo: "asc" },
      take: limit,
    });
  }

  getMessageById(scope: ConversationScope, conversationId: string, messageId: string) {
    this.validateScope(scope);
    if (!conversationId.trim() || !messageId.trim()) return Promise.resolve(null);

    return this.prisma.conversationMessage.findFirst({
      where: {
        id: messageId,
        tenantId: scope.tenantId,
        conversationId,
        conversation: {
          is: {
            tenantId: scope.tenantId,
            userId: scope.userId,
            sessionId: scope.sessionId,
          },
        },
      },
    });
  }

  saveSummary(
    scope: ConversationScope,
    conversationId: string,
    input: SaveSummaryInput,
  ) {
    this.validateScope(scope);
    if (!input.summaryText.trim()) throw new Error("summaryText must not be empty");
    if (!Number.isInteger(input.throughSequenceNo) || input.throughSequenceNo < 1) {
      throw new Error("throughSequenceNo must be a positive integer");
    }

    return this.prisma.$transaction(async (transaction) => {
      const advanced = await transaction.conversation.updateMany({
        where: {
          tenantId: scope.tenantId,
          id: conversationId,
          userId: scope.userId,
          sessionId: scope.sessionId,
          nextSequenceNo: { gte: input.throughSequenceNo },
          summaryThroughSequenceNo: { lt: input.throughSequenceNo },
        },
        data: {
          summaryThroughSequenceNo: input.throughSequenceNo,
          nextSummaryVersion: { increment: 1 },
        },
      });
      if (advanced.count !== 1) throw new SummaryCheckpointError();

      const conversation = await transaction.conversation.findUniqueOrThrow({
        where: { tenantId_id: { tenantId: scope.tenantId, id: conversationId } },
        select: { nextSummaryVersion: true },
      });

      return transaction.conversationSummary.create({
        data: {
          tenantId: scope.tenantId,
          conversationId,
          version: conversation.nextSummaryVersion,
          summaryText: input.summaryText,
          throughSequenceNo: input.throughSequenceNo,
        },
      });
    });
  }

  getLatestSummary(scope: ConversationScope, conversationId: string) {
    this.validateScope(scope);
    return this.prisma.conversationSummary.findFirst({
      where: {
        tenantId: scope.tenantId,
        conversationId,
        conversation: {
          is: {
            tenantId: scope.tenantId,
            userId: scope.userId,
            sessionId: scope.sessionId,
          },
        },
      },
      orderBy: { version: "desc" },
    });
  }

  listSummaryVersions(scope: ConversationScope, conversationId: string) {
    this.validateScope(scope);
    return this.prisma.conversationSummary.findMany({
      where: {
        tenantId: scope.tenantId,
        conversationId,
        conversation: {
          is: {
            tenantId: scope.tenantId,
            userId: scope.userId,
            sessionId: scope.sessionId,
          },
        },
      },
      orderBy: { version: "asc" },
    });
  }

  /**
   * The user's messages due for extraction across all their sessions (pending extraction outlives
   * the session that saved the message), oldest first. Skips messages another run has claimed,
   * ones waiting for their next try, and ones out of tries.
   */
  listPendingExtractions(
    scope: MemoryScope,
    options: { excludeIds: string[]; limit: number },
  ): Promise<PendingExtractionMessage[]> {
    return this.prisma.conversationMessage.findMany({
      where: {
        tenantId: scope.tenantId,
        pendingExtraction: true,
        role: MessageRole.user,
        conversation: { userId: scope.userId },
        ...this.dueForExtraction(new Date()),
        ...(options.excludeIds.length > 0 ? { id: { notIn: options.excludeIds } } : {}),
      },
      orderBy: [{ createdAt: "asc" }, { conversationId: "asc" }, { sequenceNo: "asc" }],
      take: options.limit,
      select: { id: true, conversationId: true, sequenceNo: true, content: true, createdAt: true, extractionAttempts: true },
    });
  }

  /** Every user with at least one message due for extraction. */
  listUsersDueForExtraction(): Promise<MemoryScope[]> {
    return this.prisma.conversation.findMany({
      where: {
        messages: { some: { pendingExtraction: true, role: MessageRole.user, ...this.dueForExtraction(new Date()) } },
      },
      distinct: ["tenantId", "userId"],
      select: { tenantId: true, userId: true },
    });
  }

  /**
   * Claims a due message, counting a try. Null when it is no longer pending or due, or another run
   * holds it. The claim runs out after EXTRACTION_CLAIM_MS, so a process that dies doesn't keep it.
   */
  async claimForExtraction(scope: MemoryScope, messageId: string): Promise<ExtractionClaim | null> {
    const now = new Date();
    const claimedUntil = new Date(now.getTime() + EXTRACTION_CLAIM_MS);
    const [claimed] = await this.prisma.conversationMessage.updateManyAndReturn({
      where: {
        tenantId: scope.tenantId,
        id: messageId,
        pendingExtraction: true,
        conversation: { userId: scope.userId },
        ...this.dueForExtraction(now),
      },
      data: { extractionClaimedUntil: claimedUntil, extractionAttempts: { increment: 1 } },
      select: { extractionAttempts: true },
    });
    return claimed ? { messageId, claimedUntil, attempt: claimed.extractionAttempts } : null;
  }

  /**
   * Ends a failed try: frees the claim and sets when the message is due again. After the last try
   * it stays pending but is left alone. Does nothing if the claim ran out and another run took it.
   */
  async failExtraction(scope: MemoryScope, claim: ExtractionClaim): Promise<void> {
    const delayMs = this.extractionRetryDelaysMs[claim.attempt - 1];
    await this.prisma.conversationMessage.updateMany({
      where: {
        tenantId: scope.tenantId,
        id: claim.messageId,
        extractionClaimedUntil: claim.claimedUntil,
        conversation: { userId: scope.userId },
      },
      data: {
        extractionClaimedUntil: null,
        nextExtractionAt: delayMs === undefined ? null : new Date(Date.now() + delayMs),
      },
    });
  }

  /** Not claimed by a live run, past its retry wait, and not out of tries (the first plus one per wait). */
  private dueForExtraction(now: Date) {
    return {
      extractionAttempts: { lte: this.extractionRetryDelaysMs.length },
      AND: [
        { OR: [{ extractionClaimedUntil: null }, { extractionClaimedUntil: { lt: now } }] },
        { OR: [{ nextExtractionAt: null }, { nextExtractionAt: { lte: now } }] },
      ],
    };
  }

  /** Up to `limit` user and assistant messages just before `sequenceNo`, oldest first. */
  async listMessagesBefore(
    scope: MemoryScope,
    conversationId: string,
    sequenceNo: number,
    limit: number,
  ): Promise<ContextMessage[]> {
    const messages = await this.prisma.conversationMessage.findMany({
      where: contextMessagesWhere(scope, conversationId, { lt: sequenceNo }),
      orderBy: { sequenceNo: "desc" },
      take: limit,
      select: { id: true, role: true, content: true },
    });
    return messages.reverse().map(toContextMessage);
  }

  /** User and assistant messages from `fromSequenceNo` through `throughSequenceNo`, oldest first. */
  async listMessagesBetween(
    scope: MemoryScope,
    conversationId: string,
    fromSequenceNo: number,
    throughSequenceNo: number,
  ): Promise<ContextMessage[]> {
    const messages = await this.prisma.conversationMessage.findMany({
      where: contextMessagesWhere(scope, conversationId, { gte: fromSequenceNo, lte: throughSequenceNo }),
      orderBy: { sequenceNo: "asc" },
      select: { id: true, role: true, content: true },
    });
    return messages.map(toContextMessage);
  }

  async markExtracted(scope: MemoryScope, messageId: string): Promise<void> {
    await this.prisma.conversationMessage.updateMany({
      where: { tenantId: scope.tenantId, id: messageId, conversation: { userId: scope.userId } },
      data: { pendingExtraction: false, extractionClaimedUntil: null, nextExtractionAt: null },
    });
  }

  private validateScope(scope: ConversationScope): void {
    for (const [name, value] of Object.entries(scope)) {
      if (!value.trim()) throw new Error(`${name} must not be empty`);
    }
  }
}

function messageKey(message: { role: string; content: string }): string {
  return `${message.role}\u0000${message.content}`;
}

/** A user or assistant message, as extraction reads it from the transcript. */
export interface ContextMessage {
  id: string;
  role: typeof MessageRole.user | typeof MessageRole.assistant;
  content: string;
}

function contextMessagesWhere(
  scope: MemoryScope,
  conversationId: string,
  sequenceNo: { lt?: number; gte?: number; lte?: number },
) {
  return {
    tenantId: scope.tenantId,
    conversationId,
    conversation: { userId: scope.userId },
    sequenceNo,
    role: { in: [MessageRole.user, MessageRole.assistant] },
  };
}

function toContextMessage(message: { id: string; role: MessageRole; content: string }): ContextMessage {
  return {
    id: message.id,
    role: message.role === MessageRole.user ? MessageRole.user : MessageRole.assistant,
    content: message.content,
  };
}
