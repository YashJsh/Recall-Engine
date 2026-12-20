import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import pg from "pg";
import { exampleEval } from "../src/evals/example.js";
import type { EvalResultFile } from "../src/harness/results.js";
import { runEval } from "../src/harness/run-eval.js";

describe("example eval", () => {
  it("runs end to end, writes a results file, and compares with the previous one", async () => {
    const resultsDir = await mkdtemp(join(tmpdir(), "eval-results-"));
    try {
      const first = await runEval(exampleEval, { runs: 2, split: "dev", resultsDir });
      const second = await runEval(exampleEval, { runs: 1, split: "dev", resultsDir });

      const files = await readdir(resultsDir);
      assert.equal(files.length, 1, "same day, eval and split share one file");
      assert.match(files[0]!, /^\d{4}-\d{2}-\d{2}-\d{4}-example-dev\.json$/);
      const written = JSON.parse(await readFile(join(resultsDir, files[0]!), "utf8")) as EvalResultFile;
      assert.equal(written.id, second.result.id);

      const { result } = first;
      assert.equal(result.runs.length, 2);
      assert.deepEqual(result.dataset.name, "example");
      assert.equal(result.dataset.released, true);
      assert.match(result.gitSha, /^[0-9a-f]{40}$|^unknown$/);
      assert.equal(result.models.judge, null);
      assert.deepEqual(result.engineConfig.options, { semanticMemoryTopK: 3, semanticMemoryScoreThreshold: 0 });
      assert.equal(result.metrics["recall@3"]?.mean, 1);
      assert.deepEqual(result.metrics["recall@3"]?.perRun, [1, 1]);
      assert.equal(result.runs[0]!.cases.length, 3);
      assert.ok(result.runs.every((run) => run.cases.every((c) => c.pass && c.split === "dev")));
      assert.notEqual(result.runs[0]!.tenant, result.runs[1]!.tenant);
      assert.ok(result.runs.every((run) => run.tenant.startsWith("eval-")));

      assert.equal(first.comparison.comparable, false);
      assert.ok(second.comparison.comparable);

      // Every run's tenant was deleted.
      const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await db.connect();
      try {
        const tenants = [...first.result.runs, ...second.result.runs].map((run) => run.tenant);
        const { rowCount } = await db.query(`SELECT 1 FROM "Tenant" WHERE "externalId" = ANY($1)`, [tenants]);
        assert.equal(rowCount, 0);
      } finally {
        await db.end();
      }
    } finally {
      await rm(resultsDir, { recursive: true, force: true });
    }
  });
});
