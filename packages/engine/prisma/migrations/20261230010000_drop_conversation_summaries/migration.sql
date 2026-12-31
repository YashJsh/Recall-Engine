-- Conversation summaries are gone: a prompt over the token budget leaves out its oldest messages instead.
DROP TABLE "ConversationSummary";
ALTER TABLE "Conversation" DROP COLUMN "nextSummaryVersion", DROP COLUMN "summaryThroughSequenceNo";
