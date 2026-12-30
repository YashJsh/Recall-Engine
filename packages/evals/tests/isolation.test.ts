import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { assertEvalTenant, IsolationError, openIsolatedRun } from "../src/isolation/isolation.js";

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
before(async () => { await db.connect(); });
after(async () => { await db.end(); });

async function tenantExists(externalId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM "Tenant" WHERE "externalId" = $1`, [externalId]);
  return (rowCount ?? 0) > 0;
}

describe("isolation", () => {
  it("refuses a tenant outside the eval- prefix before any write", async () => {
    const tenant = `prod-${randomUUID()}`;
    await assert.rejects(openIsolatedRun(tenant), IsolationError);
    assert.equal(await tenantExists(tenant), false);
  });

  it("refuses look-alike tenant names", () => {
    for (const tenant of ["eval", "eval-", "Eval-x", "evaluation-x", " eval-x", "x-eval-y"]) {
      assert.throws(() => assertEvalTenant(tenant), IsolationError, tenant);
    }
  });

  it("gives an eval tenant a fresh scope and deletes everything on cleanup", async () => {
    const tenant = `eval-isolation-test-${randomUUID()}`;
    const run = await openIsolatedRun(tenant);
    const userScope = { tenantId: run.scope.tenantId, userId: run.scope.userId };
    const conversation = await run.engine.conversations.create(run.scope);
    const { appended } = await run.engine.conversations.appendMessages(run.scope, conversation.id, [
      { role: "user", content: "I keep bees on my balcony." },
    ]);
    await run.engine.semanticMemory.saveFact({
      scope: userScope, content: "The user keeps bees.", category: "identity_personal_life",
      sourceConversationId: conversation.id, sourceMessageId: appended[0]!.id,
    });
    assert.equal(await tenantExists(tenant), true);

    await run.cleanup();

    assert.equal(await tenantExists(tenant), false);
    const vectors = await fetch(`${process.env.QDRANT_URL ?? "http://127.0.0.1:6333"}/collections/eval_facts/points/count`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ exact: true, filter: { must: [{ key: "tenantId", match: { value: run.scope.tenantId } }] } }),
    });
    assert.equal(((await vectors.json()) as { result: { count: number } }).result.count, 0);
  });
});
