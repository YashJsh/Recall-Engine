import type { PrismaClient } from "../generated/prisma/client.js";

export interface EnsureScopeInput {
  tenant: string;
  userExternalId: string;
  sessionExternalId: string;
}

export interface EnsuredScope {
  tenantId: string;
  userId: string;
  sessionId: string;
}

/**
 * Maps a host application's external IDs to Recall's tenant, user, and session rows.
 *
 * Each step is a single `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` on a unique key, so
 * concurrent calls with the same inputs converge on one row instead of racing a find-then-create.
 * The no-op update is what makes RETURNING yield the existing row on conflict.
 */
export class Identities {
  constructor(private readonly prisma: PrismaClient) {}

  async ensureScope(input: EnsureScopeInput): Promise<EnsuredScope> {
    requireExternalId(input.tenant, "tenant");
    requireExternalId(input.userExternalId, "userExternalId");
    requireExternalId(input.sessionExternalId, "sessionExternalId");

    const tenantId = await this.returningId(this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "Tenant" ("id", "externalId", "name")
      VALUES (gen_random_uuid(), ${input.tenant}, ${input.tenant})
      ON CONFLICT ("externalId") DO UPDATE SET "externalId" = EXCLUDED."externalId"
      RETURNING "id"
    `);
    const userId = await this.returningId(this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "User" ("id", "tenantId", "externalId")
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${input.userExternalId})
      ON CONFLICT ("tenantId", "externalId") DO UPDATE SET "externalId" = EXCLUDED."externalId"
      RETURNING "id"
    `);
    const sessionId = await this.returningId(this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "Session" ("id", "tenantId", "userId", "externalId")
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${userId}::uuid, ${input.sessionExternalId})
      ON CONFLICT ("tenantId", "userId", "externalId") DO UPDATE SET "externalId" = EXCLUDED."externalId"
      RETURNING "id"
    `);

    return { tenantId, userId, sessionId };
  }

  private async returningId(query: Promise<Array<{ id: string }>>): Promise<string> {
    const id = (await query)[0]?.id;
    if (!id) throw new Error("ensureScope did not return a row ID");
    return id;
  }
}

function requireExternalId(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
}
