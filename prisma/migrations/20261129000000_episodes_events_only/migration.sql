-- Episodic memory holds event episodes only (#14).

-- Conversation episodes were never written by released code; remove any leftovers.
DELETE FROM "Episode" WHERE "type" = 'conversation' OR "sourceMessageId" IS NULL;

-- DropIndex
DROP INDEX "Episode_tenantId_sourceConversationId_type_dedupeKey_key";

-- AlterTable
ALTER TABLE "Episode" DROP COLUMN "endedAt",
DROP COLUMN "throughSequenceNo",
DROP COLUMN "type",
ALTER COLUMN "sourceMessageId" SET NOT NULL;

-- DropEnum
DROP TYPE "EpisodeType";

-- CreateIndex
CREATE UNIQUE INDEX "Episode_tenantId_sourceMessageId_dedupeKey_key" ON "Episode"("tenantId", "sourceMessageId", "dedupeKey");
