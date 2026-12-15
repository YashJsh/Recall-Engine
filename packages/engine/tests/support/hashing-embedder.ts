import type { TextEmbedder } from "../../src/memory-index/vector-index.js";

/** Deterministic 384-d embedder: one dimension per word hash, so shared words mean higher similarity. */
export class HashingEmbedder implements TextEmbedder {
  async embedPassage(text: string) { return this.embed(text); }
  async embedQuery(text: string) { return this.embed(text); }
  private embed(text: string): number[] {
    const vector = new Array<number>(384).fill(0);
    for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
      let hash = 0;
      for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % 384;
      vector[hash] = (vector[hash] ?? 0) + 1;
    }
    vector[383] = (vector[383] ?? 0) + 0.01;
    return vector;
  }
}
