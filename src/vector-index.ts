import { QdrantClient } from "@qdrant/js-client-rest";
import { EmbeddingModel, FlagEmbedding } from "fastembed";

const VECTOR_SIZE = 384;
const DEFAULT_URL = "http://127.0.0.1:6333";

export type VectorPayload = Record<string, string>;

export interface VectorPoint {
  id: string;
  /** Embedded as a passage. */
  text: string;
  payload: VectorPayload;
}

export interface VectorHit {
  id: string;
  score: number;
}

/**
 * Similarity index over memory text. It is never authoritative: callers re-check hits in PostgreSQL.
 * `query` returns at most `limit` points whose payload equals every `filter` field, best match first.
 */
export interface VectorIndex {
  /** Inserts or replaces the point, including its whole payload. */
  upsert(point: VectorPoint): Promise<void>;
  /** Merges fields into an existing point's payload. */
  setPayload(id: string, payload: VectorPayload): Promise<void>;
  query(text: string, filter: VectorPayload, limit: number): Promise<VectorHit[]>;
  /** Fails when the index cannot be reached; changes nothing. */
  checkConnection(): Promise<void>;
}

export interface TextEmbedder {
  embedPassage(text: string): Promise<number[]>;
  embedQuery(text: string): Promise<number[]>;
}

export interface QdrantAdapter {
  collectionExists(collectionName: string): Promise<{ exists: boolean }>;
  createCollection(collectionName: string, config: {
    vectors: { size: number; distance: "Cosine" };
  }): Promise<boolean>;
  createPayloadIndex(collectionName: string, config: {
    field_name: string;
    field_schema: "keyword";
  }): Promise<unknown>;
  upsert(collectionName: string, input: {
    wait: boolean;
    points: Array<{ id: string; vector: number[]; payload: VectorPayload }>;
  }): Promise<unknown>;
  setPayload(collectionName: string, input: {
    wait: boolean;
    points: string[];
    payload: VectorPayload;
  }): Promise<unknown>;
  query(collectionName: string, input: {
    query: number[];
    limit: number;
    with_payload: false;
    filter: { must: Array<{ key: string; match: { value: string } }> };
  }): Promise<{ points: Array<{ id: string | number; score: number }> }>;
}

export interface QdrantVectorIndexOptions {
  collectionName: string;
  /** Payload fields that get a keyword index when the collection is created. */
  payloadFields: string[];
  embedder: TextEmbedder;
  url?: string;
  client?: QdrantAdapter;
}

/** Qdrant collection, created on first use; a failed creation is retried on the next call. */
export class QdrantVectorIndex implements VectorIndex {
  private readonly client: QdrantAdapter;
  private collectionReady?: Promise<void>;

  constructor(private readonly options: QdrantVectorIndexOptions) {
    this.client = options.client ?? new QdrantClient({
      url: options.url ?? process.env.QDRANT_URL ?? DEFAULT_URL,
    }) as unknown as QdrantAdapter;
  }

  async checkConnection(): Promise<void> {
    await this.client.collectionExists(this.options.collectionName);
  }

  async upsert(point: VectorPoint): Promise<void> {
    await this.ensureCollection();
    const vector = validVector(await this.options.embedder.embedPassage(point.text));
    await this.client.upsert(this.options.collectionName, {
      wait: true,
      points: [{ id: point.id, vector, payload: point.payload }],
    });
  }

  async setPayload(id: string, payload: VectorPayload): Promise<void> {
    await this.ensureCollection();
    await this.client.setPayload(this.options.collectionName, { wait: true, points: [id], payload });
  }

  async query(text: string, filter: VectorPayload, limit: number): Promise<VectorHit[]> {
    validLimit(limit);
    await this.ensureCollection();
    const vector = validVector(await this.options.embedder.embedQuery(text));
    const result = await this.client.query(this.options.collectionName, {
      query: vector,
      limit,
      with_payload: false,
      filter: { must: Object.entries(filter).map(([key, value]) => ({ key, match: { value } })) },
    });
    return result.points.map((point) => ({ id: String(point.id), score: point.score }));
  }

  private ensureCollection(): Promise<void> {
    this.collectionReady ??= this.createCollectionIfMissing().catch((error: unknown) => {
      this.collectionReady = undefined;
      throw error;
    });
    return this.collectionReady;
  }

  private async createCollectionIfMissing(): Promise<void> {
    const { collectionName, payloadFields } = this.options;
    if ((await this.client.collectionExists(collectionName)).exists) return;
    await this.client.createCollection(collectionName, { vectors: { size: VECTOR_SIZE, distance: "Cosine" } });
    for (const field_name of payloadFields) {
      await this.client.createPayloadIndex(collectionName, { field_name, field_schema: "keyword" });
    }
  }
}

/** Process-local index with cosine similarity; for tests and local experiments. */
export class InMemoryVectorIndex implements VectorIndex {
  private readonly points = new Map<string, { vector: number[]; payload: VectorPayload }>();

  constructor(private readonly embedder: TextEmbedder) {}

  async checkConnection(): Promise<void> {}

  async upsert(point: VectorPoint): Promise<void> {
    const vector = validVector(await this.embedder.embedPassage(point.text));
    this.points.set(point.id, { vector, payload: { ...point.payload } });
  }

  async setPayload(id: string, payload: VectorPayload): Promise<void> {
    const point = this.points.get(id);
    if (point) Object.assign(point.payload, payload);
  }

  async query(text: string, filter: VectorPayload, limit: number): Promise<VectorHit[]> {
    validLimit(limit);
    const query = validVector(await this.embedder.embedQuery(text));
    return [...this.points]
      .filter(([, { payload }]) => Object.entries(filter).every(([key, value]) => payload[key] === value))
      .map(([id, { vector }]) => ({ id, score: cosine(query, vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

/** BGE-small (384-d), loaded once on first use. */
export class FastEmbedTextEmbedder implements TextEmbedder {
  private modelPromise?: Promise<FlagEmbedding>;

  async embedPassage(text: string): Promise<number[]> {
    const model = await this.getModel();
    const first = await model.passageEmbed([text], 1).next();
    const vector = first.value?.[0];
    if (!vector) throw new Error("FastEmbed did not return a passage embedding");
    return vector;
  }

  async embedQuery(text: string): Promise<number[]> {
    return (await this.getModel()).queryEmbed(text);
  }

  private getModel(): Promise<FlagEmbedding> {
    this.modelPromise ??= FlagEmbedding.init({
      model: EmbeddingModel.BGESmallENV15,
      showDownloadProgress: true,
    });
    return this.modelPromise;
  }
}

function validVector(vector: number[]): number[] {
  if (vector.length !== VECTOR_SIZE || vector.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding must contain ${VECTOR_SIZE} finite numbers`);
  }
  return vector;
}

function validLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer between 1 and 100");
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! ** 2;
    normB += b[i]! ** 2;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}
