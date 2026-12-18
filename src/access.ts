import type { MemoryNode, MemoryStore } from "./types/memory.js";

export class RecallRecordingError extends Error {
  constructor(attempted: number, succeeded: number, cause: unknown) {
    super(`recall hit recording failed: attempted ${attempted}, succeeded ${succeeded}`, { cause });
  }
}

// Fold legacy access anchors into the current operational counters.
export function foldRecallAnchors<T extends Pick<MemoryNode, "temporalAnchors" | "recallCount" | "lastRecalledAt">>(node: T): T {
  const recalls = node.temporalAnchors.filter(a => a.event === "recalled");
  if (!recalls.length) return node;
  const last = [node.lastRecalledAt, ...recalls.map(a => a.timestamp)]
    .filter((at): at is string => at !== undefined)
    .reduce((a, b) => Date.parse(a) >= Date.parse(b) ? a : b);
  return { ...node, recallCount: recallCount(node), lastRecalledAt: last,
    temporalAnchors: node.temporalAnchors.filter(a => a.event !== "recalled") };
}
export function incrementRecall(node: MemoryNode): MemoryNode {
  const folded = foldRecallAnchors(node);
  const lastRecalledAt = new Date(Math.max(Date.now(), Date.parse(folded.lastRecalledAt ?? "") || 0)).toISOString();
  return { ...folded, recallCount: recallCount(folded) + 1, lastRecalledAt };
}

export function preserveRecallAccounting(node: MemoryNode, existing?: MemoryNode): MemoryNode {
  if (!existing) return node;
  const count = Math.max(recallCount(node), recallCount(existing));
  const last = [node.lastRecalledAt, existing.lastRecalledAt]
    .filter((at): at is string => at !== undefined)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return { ...node, ...(count ? { recallCount: count } : {}), ...(last ? { lastRecalledAt: last } : {}) };
}

/**
 * Record only facts returned to a caller. A store with `recordRecalls` takes
 * the whole recall as one write; any other store is written once per hit.
 */
export async function recordRecallHits(store: MemoryStore, hits: readonly MemoryNode[]): Promise<MemoryNode[]> {
  if (hits.length === 0) return [];
  if (store.recordRecalls) {
    let recorded: MemoryNode[];
    try {
      recorded = await store.recordRecalls(hits.map((h) => h.nodeId));
    } catch (cause) {
      throw new RecallRecordingError(hits.length, 0, cause);
    }
    if (recorded.length < hits.length) {
      throw new RecallRecordingError(recorded.length + 1, recorded.length, new Error(`Memory node not found: ${hits[recorded.length]!.nodeId}`));
    }
    return recorded.map(foldRecallAnchors);
  }
  const recorded: MemoryNode[] = [];
  for (const hit of hits) {
    try {
      recorded.push(foldRecallAnchors(await store.updateNode(hit.nodeId, {}, "recalled")));
    } catch (cause) {
      throw new RecallRecordingError(recorded.length + 1, recorded.length, cause);
    }
  }
  return recorded;
}

export function recallCount(node: Pick<MemoryNode, "temporalAnchors" | "recallCount">): number {
  return (node.recallCount ?? 0) + node.temporalAnchors.filter((a) => a.event === "recalled").length;
}
