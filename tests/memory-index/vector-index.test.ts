import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { QdrantClient } from "@qdrant/js-client-rest";
import {
  InMemoryVectorIndex,
  QdrantVectorIndex,
  type QdrantAdapter,
  type TextEmbedder,
  type VectorIndex,
} from "../../src/memory-index/vector-index.js";
import { HashingEmbedder } from "../support/hashing-embedder.js";

async function qdrantAvailable(): Promise<boolean> {
  try {
    await new QdrantClient({ url: process.env.QDRANT_URL ?? "http://127.0.0.1:6333" }).getCollections();
    return true;
  } catch {
    return false;
  }
}

function contract(name: string, create: (embedder?: TextEmbedder) => Promise<VectorIndex>, skip: () => Promise<boolean>) {
  describe(`VectorIndex contract: ${name}`, () => {
    it("returns only points whose payload matches every filter field, best match first", async (t) => {
      if (await skip()) return t.skip("adapter unavailable");
      const index = await create();
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
      await index.upsert({ id: a, text: "user prefers redis for caching", payload: { userId: "u1", status: "active" } });
      await index.upsert({ id: b, text: "user likes hiking on weekends", payload: { userId: "u1", status: "active" } });
      await index.upsert({ id: c, text: "user prefers redis for caching", payload: { userId: "u2", status: "active" } });

      const hits = await index.query("redis caching", { userId: "u1", status: "active" }, 5);

      assert.deepEqual(hits.map(({ id }) => id).sort(), [a, b].sort());
      assert.equal(hits[0]?.id, a);
      assert.ok(hits[0]!.score > hits[1]!.score);
    });

    it("setPayload changes which filters a point matches", async (t) => {
      if (await skip()) return t.skip("adapter unavailable");
      const index = await create();
      const id = randomUUID();
      await index.upsert({ id, text: "user prefers postgres", payload: { userId: "u1", status: "active" } });

      await index.setPayload(id, { status: "superseded" });

      assert.deepEqual(await index.query("postgres", { userId: "u1", status: "active" }, 5), []);
      assert.deepEqual(
        (await index.query("postgres", { userId: "u1", status: "superseded" }, 5)).map(({ id: hit }) => hit),
        [id],
      );
    });

    it("upserting an existing id replaces its text and payload", async (t) => {
      if (await skip()) return t.skip("adapter unavailable");
      const index = await create();
      const id = randomUUID();
      await index.upsert({ id, text: "first", payload: { userId: "u1" } });
      await index.upsert({ id, text: "second", payload: { userId: "u2" } });

      assert.deepEqual(await index.query("second", { userId: "u1" }, 5), []);
      assert.deepEqual((await index.query("second", { userId: "u2" }, 5)).map(({ id: hit }) => hit), [id]);
    });

    it("rejects an embedding of the wrong size", async (t) => {
      if (await skip()) return t.skip("adapter unavailable");
      const index = await create(new BrokenEmbedder());
      await assert.rejects(index.upsert({ id: randomUUID(), text: "x", payload: {} }), /384 finite numbers/);
    });

    it("honours the limit", async (t) => {
      if (await skip()) return t.skip("adapter unavailable");
      const index = await create();
      for (let i = 0; i < 4; i += 1) {
        await index.upsert({ id: randomUUID(), text: `note ${i}`, payload: { userId: "u1" } });
      }
      assert.equal((await index.query("note", { userId: "u1" }, 2)).length, 2);
    });
  });
}

const embedder = new HashingEmbedder();

class BrokenEmbedder implements TextEmbedder {
  async embedPassage() { return [1, 2]; }
  async embedQuery() { return [1, 2]; }
}
contract("in-memory", async (custom) => new InMemoryVectorIndex(custom ?? embedder), async () => false);
const qdrantCollections: string[] = [];
contract(
  "qdrant",
  async (custom) => {
    const collectionName = `test_vector_index_${randomUUID().replaceAll("-", "")}`;
    qdrantCollections.push(collectionName);
    return new QdrantVectorIndex({ collectionName, payloadFields: ["userId", "status"], embedder: custom ?? embedder });
  },
  async () => !(await qdrantAvailable()),
);
after(async () => {
  const client = new QdrantClient({ url: process.env.QDRANT_URL ?? "http://127.0.0.1:6333" });
  await Promise.all(qdrantCollections.map((name) => client.deleteCollection(name)));
});

describe("QdrantVectorIndex", () => {
  it("retries collection creation after a failed first attempt", async () => {
    let attempts = 0;
    const upserts: string[] = [];
    const client = {
      async collectionExists() {
        attempts += 1;
        if (attempts === 1) throw new Error("qdrant down");
        return { exists: true };
      },
      async createCollection() { return true; },
      async createPayloadIndex() { return undefined; },
      async upsert(_name: string, input: { points: Array<{ id: string }> }) {
        upserts.push(...input.points.map(({ id }) => id));
      },
      async setPayload() { return undefined; },
      async query() { return { points: [] }; },
    } satisfies QdrantAdapter;
    const index = new QdrantVectorIndex({ collectionName: "c", payloadFields: [], embedder, client });

    await assert.rejects(index.upsert({ id: "p1", text: "x", payload: {} }), /qdrant down/);
    await index.upsert({ id: "p1", text: "x", payload: {} });

    assert.deepEqual(upserts, ["p1"]);
  });

  it("rejects an embedding of the wrong size", async () => {
    const badEmbedder: TextEmbedder = { embedPassage: async () => [1, 2], embedQuery: async () => [1, 2] };
    const client = {
      async collectionExists() { return { exists: true }; },
      async createCollection() { return true; },
      async createPayloadIndex() { return undefined; },
      async upsert() { return undefined; },
      async setPayload() { return undefined; },
      async query() { return { points: [] }; },
    } satisfies QdrantAdapter;
    const index = new QdrantVectorIndex({ collectionName: "c", payloadFields: [], embedder: badEmbedder, client });

    await assert.rejects(index.upsert({ id: "p1", text: "x", payload: {} }), /384 finite numbers/);
  });
});
