-- AlterTable
ALTER TABLE "ConversationMessage" ADD COLUMN "extractionAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "nextExtractionAt" TIMESTAMPTZ(6);
