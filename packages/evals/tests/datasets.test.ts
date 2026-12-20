import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DatasetIntegrityError, loadDataset, releaseDataset } from "../src/harness/datasets.js";
import { EVALS } from "../src/evals/index.js";
import { DATASETS_DIR } from "../src/paths.js";

let dir: string;

async function writeCases(version: string, split: string, cases: unknown[]) {
  await mkdir(join(dir, "demo", version, split), { recursive: true });
  await writeFile(join(dir, "demo", version, split, "cases.json"), JSON.stringify(cases));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "datasets-"));
  await writeCases("v1", "dev", [{ id: "a" }, { id: "b" }]);
  await writeCases("v1", "heldout", [{ id: "c" }]);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("loadDataset", () => {
  it("loads the requested split, tagging each case", async () => {
    const dev = await loadDataset(dir, "demo", "dev");
    assert.deepEqual(dev.cases, [{ id: "a", split: "dev" }, { id: "b", split: "dev" }]);
    assert.equal(dev.version, "v1");
    assert.equal(dev.released, false);
    const all = await loadDataset(dir, "demo", "all");
    assert.deepEqual(all.cases.map((c) => [c.id, c.split]), [["a", "dev"], ["b", "dev"], ["c", "heldout"]]);
  });

  it("picks the highest version by number", async () => {
    await writeCases("v2", "dev", [{ id: "two" }]);
    await writeCases("v10", "dev", [{ id: "ten" }]);
    assert.equal((await loadDataset(dir, "demo", "dev")).version, "v10");
  });

  it("rejects duplicate case IDs", async () => {
    await writeCases("v1", "heldout", [{ id: "a" }]);
    await assert.rejects(loadDataset(dir, "demo", "all"), /duplicate case id "a"/);
  });

  it("lets an unreleased version change", async () => {
    const before = await loadDataset(dir, "demo", "dev");
    await writeCases("v1", "dev", [{ id: "a" }, { id: "b" }, { id: "d" }]);
    const after = await loadDataset(dir, "demo", "dev");
    assert.notEqual(after.hash, before.hash);
  });

  it("refuses a released version whose files changed, asking for a new version", async () => {
    const hash = await releaseDataset(dir, "demo", "v1");
    const loaded = await loadDataset(dir, "demo", "dev");
    assert.equal(loaded.released, true);
    assert.equal(loaded.hash, hash);

    await writeCases("v1", "heldout", [{ id: "c", note: "edited" }]);
    await assert.rejects(loadDataset(dir, "demo", "dev"), (error: unknown) => {
      assert.ok(error instanceof DatasetIntegrityError);
      assert.match(error.message, /demo\/v1 has changed since it was released/);
      assert.match(error.message, /copy it to a new version folder \(e\.g\. demo\/v2\)/);
      return true;
    });
  });

  it("refuses a released version with an added file", async () => {
    await releaseDataset(dir, "demo", "v1");
    await writeFile(join(dir, "demo", "v1", "dev", "more.json"), "[]");
    await assert.rejects(loadDataset(dir, "demo", "dev"), DatasetIntegrityError);
  });

  it("refuses to release a version twice", async () => {
    await releaseDataset(dir, "demo", "v1");
    await assert.rejects(releaseDataset(dir, "demo", "v1"), /already released/);
    const hashes = JSON.parse(await readFile(join(dir, "hashes.json"), "utf8")) as Record<string, string>;
    assert.deepEqual(Object.keys(hashes), ["demo/v1"]);
  });
});

describe("committed datasets", () => {
  it("are released (frozen) in the version each eval runs", async () => {
    for (const definition of Object.values(EVALS)) {
      const dataset = await loadDataset(DATASETS_DIR, definition.dataset, "all", definition.datasetVersion);
      assert.equal(dataset.released, true, `${dataset.name}/${dataset.version}`);
    }
    assert.equal((await loadDataset(DATASETS_DIR, "judge-check", "all", "v1")).released, true, "judge-check/v1");
  });
});
