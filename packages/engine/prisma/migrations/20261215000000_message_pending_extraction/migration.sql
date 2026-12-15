-- AlterTable
ALTER TABLE "ConversationMessage" ADD COLUMN "pendingExtraction" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "ConversationMessage_tenantId_pendingExtraction_idx" ON "ConversationMessage"("tenantId", "pendingExtraction");
