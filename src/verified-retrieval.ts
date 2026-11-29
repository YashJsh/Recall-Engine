import type { VectorIndex, VectorPayload } from "./vector-index.js";

export interface MemoryRetrievalOptions {
  limit?: number;
  /** Minimum similarity score (0–1). */
  scoreThreshold?: number;
}

/** The memory was saved in PostgreSQL but its vector index write failed; call `reindex` with `memoryId`. */
export class MemoryIndexError extends Error {
  constructor(readonly memoryId: string, options?: ErrorOptions) {
    super(`Memory ${memoryId} was saved but could not be indexed; reindex it to make it retrievable`, options);
    this.name = "MemoryIndexError";
  }
}

/** Writes to the vector index after a PostgreSQL commit, reporting failure as MemoryIndexError. */
export async function indexAfterCommit(memoryId: string, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    throw new MemoryIndexError(memoryId, { cause: error });
  }
}

/**
 * Queries the index, applies the score threshold, then re-reads every hit from PostgreSQL.
 * Hits that `load` cannot find (missing, out of scope, or no longer eligible) are dropped;
 * order follows the index score.
 */
export async function retrieveVerified<T>(
  index: VectorIndex,
  queryText: string,
  filter: VectorPayload,
  options: MemoryRetrievalOptions & { defaultLimit: number },
  load: (id: string) => Promise<T | null>,
): Promise<Array<VerifiedHit<T>>> {
  if (!queryText.trim()) throw new Error("queryText must not be empty");
  const hits = (await index.query(queryText, filter, options.limit ?? options.defaultLimit))
    .filter(({ score }) => options.scoreThreshold === undefined || score >= options.scoreThreshold);
  const verified = await Promise.all(hits.map(async ({ id, score }): Promise<VerifiedHit<T> | null> => {
    const record = await load(id);
    return record === null ? null : { record, score };
  }));
  return verified.filter((hit): hit is VerifiedHit<T> => hit !== null);
}

interface VerifiedHit<T> {
  record: T;
  score: number;
}
