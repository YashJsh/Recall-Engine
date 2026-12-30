-- Six categories instead of three. Existing facts move to the closest new one.
ALTER TYPE "SemanticMemoryCategory" RENAME TO "SemanticMemoryCategory_old";
CREATE TYPE "SemanticMemoryCategory" AS ENUM ('identity_personal_life', 'relationships_social_life', 'career_education', 'goals_aspirations', 'preferences_beliefs', 'projects_instructions');
ALTER TABLE "SemanticMemory" ALTER COLUMN "category" TYPE "SemanticMemoryCategory" USING (
  CASE "category"::text
    WHEN 'profile' THEN 'identity_personal_life'
    WHEN 'preference' THEN 'preferences_beliefs'
    WHEN 'project_fact' THEN 'projects_instructions'
  END
)::"SemanticMemoryCategory";
DROP TYPE "SemanticMemoryCategory_old";

-- When the user said it: the source message's time, for existing memories too.
ALTER TABLE "SemanticMemory" ADD COLUMN "statedAt" TIMESTAMPTZ(6), ADD COLUMN "validUntil" TIMESTAMPTZ(6);
UPDATE "SemanticMemory" AS memory SET "statedAt" = message."createdAt"
  FROM "ConversationMessage" AS message
  WHERE message."tenantId" = memory."tenantId" AND message."id" = memory."sourceMessageId";
ALTER TABLE "SemanticMemory" ALTER COLUMN "statedAt" SET NOT NULL;

ALTER TABLE "Episode" ADD COLUMN "statedAt" TIMESTAMPTZ(6);
UPDATE "Episode" AS episode SET "statedAt" = message."createdAt"
  FROM "ConversationMessage" AS message
  WHERE message."tenantId" = episode."tenantId" AND message."id" = episode."sourceMessageId";
ALTER TABLE "Episode" ALTER COLUMN "statedAt" SET NOT NULL;
