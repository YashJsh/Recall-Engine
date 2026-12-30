import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { MessageRole } from "../generated/prisma/enums.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Durable memory (semantic facts and episodes) belongs to a user across sessions. */
export type MemoryScope = {
  tenantId: string;
  userId: string;
};

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function assertMemoryScope(scope: MemoryScope): void {
  if (!isUuid(scope.tenantId)) throw new Error("tenantId must be a UUID");
  if (!isUuid(scope.userId)) throw new Error("userId must be a UUID");
}

/**
 * Finds the user message a memory cites, only when it belongs to this tenant, user, and conversation.
 * Accepts a transaction client so callers can check the source inside their own transaction.
 */
export async function findOwnedUserMessage(
  db: PrismaClient | Prisma.TransactionClient,
  scope: MemoryScope,
  conversationId: string,
  messageId: string,
): Promise<{ id: string; createdAt: Date } | null> {
  if (!isUuid(conversationId) || !isUuid(messageId)) return null;
  return db.conversationMessage.findFirst({
    where: {
      tenantId: scope.tenantId,
      conversationId,
      id: messageId,
      role: MessageRole.user,
      conversation: { is: { tenantId: scope.tenantId, userId: scope.userId } },
    },
    select: { id: true, createdAt: true },
  });
}

/** Whitespace- and case-insensitive form of memory text, used to detect duplicates. */
export function normalizeMemoryText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}
