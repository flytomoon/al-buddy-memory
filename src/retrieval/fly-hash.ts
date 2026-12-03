import type { EmbeddingVector } from "../types/memory.js";

const GROUPS = 64;
const GROUP_WIDTH = 16;
const PROJECTION_WIDTH = 6;
const MIN_MATCHES = 5;
export const FLY_HASH_MIN_ROWS = 2048;
export const FLY_HASH_MIN_DIMENSIONS = 16;

/**
 * Grouped winner-take-all over sparse signed random projections. Each group
 * selects one winner and indexes its row offsets in a posting list. A fixed
 * overlap threshold lets an out-of-scope row neither displace a visible row
 * from the shortlist nor affect its exact cosine score.
 */
export class FlyHashIndex {
  private readonly projections: Uint32Array;
  private readonly postings: number[][] = Array.from({ length: GROUPS * GROUP_WIDTH }, () => []);

  constructor(private readonly rows: EmbeddingVector[], dimensions: number) {
    // A fixed local seed keeps the projection independent of the indexed rows.
    let seed = 0x54c219a3;
    this.projections = Uint32Array.from({ length: GROUPS * GROUP_WIDTH * PROJECTION_WIDTH }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % dimensions;
    });
    for (const [row, embedding] of rows.entries()) {
      for (let group = 0; group < GROUPS; group += 1) {
        this.postings[this.winner(embedding.vector, group)]!.push(row);
      }
    }
  }

  candidates(query: number[]): EmbeddingVector[] | undefined {
    // The exact path handles zero and non-finite queries with its usual rules.
    if (!query.every(Number.isFinite) || !query.some((x) => x !== 0)) return undefined;
    const matches = new Uint8Array(this.rows.length);
    const candidates: EmbeddingVector[] = [];
    for (let group = 0; group < GROUPS; group += 1) {
      for (const row of this.postings[this.winner(query, group)]!) {
        const count = matches[row]! + 1;
        matches[row] = count;
        if (count === MIN_MATCHES) candidates.push(this.rows[row]!);
      }
    }
    return candidates.length === this.rows.length ? undefined : candidates;
  }

  private winner(vector: ArrayLike<number>, group: number): number {
    const start = group * GROUP_WIDTH;
    const end = start + GROUP_WIDTH;
    let best = start;
    let max = -Infinity;
    const axes = this.projections;
    for (let projection = start; projection < end; projection += 1) {
      // Each projection sums three random coordinates and subtracts three.
      const offset = projection * PROJECTION_WIDTH;
      const score = vector[axes[offset]!]! + vector[axes[offset + 1]!]! + vector[axes[offset + 2]!]!
        - vector[axes[offset + 3]!]! - vector[axes[offset + 4]!]! - vector[axes[offset + 5]!]!;
      if (score > max) {
        max = score;
        best = projection;
      }
    }
    return best;
  }
}
