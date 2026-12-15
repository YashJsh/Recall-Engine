-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN "externalId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Tenant_externalId_key" ON "Tenant"("externalId");

-- Backfill the Next demo's existing tenant so ensureScope finds it instead of creating a new
-- tenant and orphaning the demo's local memories. Does nothing when that tenant does not exist.
UPDATE "Tenant"
SET "externalId" = 'recall-engine-next-demo'
WHERE "id" = (
  SELECT "id" FROM "Tenant"
  WHERE "name" = 'Recall Engine Local Demo' AND "externalId" IS NULL
  ORDER BY "createdAt"
  LIMIT 1
);
