import { connectRecallEngine, type RecallEngine, type RecallEngineOptions, type RecallMemoryScope } from "@recall/engine";
import { EVAL_EXTRACTION_RETRY_DELAYS_MS } from "../harness/pending-extraction.js";
import pg from "pg";

export const EVAL_TENANT_PREFIX = "eval-";
export const EVAL_FACT_COLLECTION = "eval_facts";
export const EVAL_EPISODE_COLLECTION = "eval_episodes";

/** An eval tried to use a tenant or collection outside the eval namespace. */
export class IsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IsolationError";
  }
}

export function assertEvalTenant(tenant: string): void {
  if (!tenant.startsWith(EVAL_TENANT_PREFIX) || tenant.length === EVAL_TENANT_PREFIX.length) {
    throw new IsolationError(`Refusing to run: tenant "${tenant}" must start with "${EVAL_TENANT_PREFIX}"`);
  }
}

export function assertEvalCollection(collection: string): void {
  if (!collection.startsWith("eval_")) {
    throw new IsolationError(`Refusing to run: Qdrant collection "${collection}" must start with "eval_"`);
  }
}

/** Engine options an eval may set. Connection targets and collections are fixed by isolation. */
export type EvalEngineOptions = Omit<RecallEngineOptions, "qdrantCollection" | "qdrantEpisodeCollection" | "databaseUrl" | "qdrantUrl" | "redisUrl">;

export interface IsolatedRun {
  engine: RecallEngine;
  scope: RecallMemoryScope;
  tenant: string;
  /** Closes the engine and deletes everything the run wrote. */
  cleanup(): Promise<void>;
}

/**
 * Opens a fresh tenant in the `eval_*` collections. The tenant is checked before anything
 * connects or writes, so a wrong tenant name fails with nothing saved.
 */
export async function openIsolatedRun(tenant: string, engineOptions: EvalEngineOptions = {}): Promise<IsolatedRun> {
  assertEvalTenant(tenant);
  assertEvalCollection(EVAL_FACT_COLLECTION);
  assertEvalCollection(EVAL_EPISODE_COLLECTION);

  const engine = await connectRecallEngine({
    extractionRetryDelaysMs: EVAL_EXTRACTION_RETRY_DELAYS_MS,
    ...engineOptions,
    qdrantCollection: EVAL_FACT_COLLECTION,
    qdrantEpisodeCollection: EVAL_EPISODE_COLLECTION,
  });
  let scope: RecallMemoryScope;
  try {
    scope = await engine.identities.ensureScope({ tenant, userExternalId: "eval-user", sessionExternalId: "eval-session" });
  } catch (error) {
    await engine.close();
    await deleteTenantData(tenant, null);
    throw error;
  }
  return {
    engine,
    scope,
    tenant,
    async cleanup() {
      await engine.close();
      await deleteTenantData(tenant, scope.tenantId);
    },
  };
}

/**
 * Deletes an eval tenant's rows (cascading to its users, conversations and memories) and its
 * vectors in the `eval_*` collections. Engine has no delete API, so this talks to Postgres and
 * Qdrant directly, and only ever for `eval-` tenants.
 */
export async function deleteTenantData(tenant: string, tenantId: string | null): Promise<void> {
  assertEvalTenant(tenant);
  if (tenantId) {
    for (const collection of [EVAL_FACT_COLLECTION, EVAL_EPISODE_COLLECTION]) {
      assertEvalCollection(collection);
      await deleteQdrantPoints(collection, tenantId);
    }
  }
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    await client.query(`DELETE FROM "Tenant" WHERE "externalId" = $1 AND "externalId" LIKE 'eval-%'`, [tenant]);
  } finally {
    await client.end();
  }
}

async function deleteQdrantPoints(collection: string, tenantId: string): Promise<void> {
  const baseUrl = (process.env.QDRANT_URL ?? "http://127.0.0.1:6333").replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/collections/${collection}/points/delete?wait=true`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filter: { must: [{ key: "tenantId", match: { value: tenantId } }] } }),
  });
  // 404: the collection was never created because the run saved nothing to it.
  if (!response.ok && response.status !== 404) {
    throw new Error(`Failed to delete eval vectors from ${collection}: HTTP ${response.status}`);
  }
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set");
  return url;
}
