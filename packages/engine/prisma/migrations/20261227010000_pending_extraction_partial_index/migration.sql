-- DropIndex
DROP INDEX "ConversationMessage_tenantId_pendingExtraction_idx";

-- CreateIndex
CREATE INDEX "ConversationMessage_pendingExtraction_idx" ON "ConversationMessage"("tenantId", "conversationId") WHERE ("pendingExtraction" = true);
