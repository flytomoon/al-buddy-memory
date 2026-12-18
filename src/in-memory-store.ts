import { foldRecallAnchors, incrementRecall, preserveRecallAccounting } from "./access.js";
import { dependentsOf, isInvalidation, retractionsFor, sourceRetraction } from "./derived.js";
import { newNodeId } from "./node-id.js";
import { compareRecency, effectiveConfidence } from "./decay.js";
import { assertPatchMutable, assertRestorable, edgeRestoreIsNoop } from "./immutable.js";
import { assertAnchorEvent, assertEdge, canonicalEdge, canonicalInstant, canonicalNew, canonicalNode, canonicalPatch, stampAfter } from "./instant.js";
import { matchesLabels, mentionsAny, normaliseLimit, queryTokens, visibleRelevance } from "./query-filter.js";
import { assertVersion, assertVersionFitsNode, buildSnapshotAsOf, mutableState, mutableStatesEqual, nodeAsOf, orderVersions, versionsEqual } from "./history.js";
import type {
  AsOfFact,
  AsOfOptions,
  AsOfSnapshot,
  GraphSnapshot,
  HistoryCapable,
  MemoryEdge,
  MemoryEmbedding,
  MemoryNode,
  MemoryQueryOptions,
  MemoryStore,
  NewMemoryNode,
  NodeVersion,
  SnapshotCapable,
} from "./types/memory.js";

/**
 * Volatile in-memory implementation of the memory graph (GOV-DAT-001 §2).
 * Faithful to the {@link MemoryStore} interface — nodes + typed edges — but
 * held in Maps, so it forgets on restart. Good for tests, short sessions,
 * and standing up an interface before the persistent (SQLite) backend is
 * wired. Swap for a durable store without changing any caller.
 */
/**
 * Every object crosses the boundary as a copy, in and out. The store used to
 * hold the caller's object and hand back its own, so `node.temporalAnchors.length = 0`
 * on a returned fact rewrote history with no anchor and no audit (review
 * 2026-09-14). SQLite gets this for free by serialising; this store has to do it.
 */
const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryStore implements MemoryStore, SnapshotCapable, HistoryCapable {
  private readonly nodes = new Map<string, MemoryNode>();
  private readonly edges = new Map<string, MemoryEdge>();
  // Embeddings keyed by `${nodeId}::${model}` — one vector per (node, model).
  private readonly embeddings = new Map<string, MemoryEmbedding>();
  private readonly versions = new Map<string, NodeVersion[]>();
  /** versionId → version, so an import is not a scan of every version per call. */
  private readonly versionIds = new Map<string, NodeVersion>();

  /** When a change to this fact happens: never before anything already on its record. */
  private stampFor(existing: MemoryNode, incoming?: MemoryNode): string {
    return stampAfter([
      ...existing.temporalAnchors.map((a) => a.timestamp),
      ...(this.versions.get(existing.nodeId) ?? []).map((v) => v.recordedAt),
    ], (incoming?.temporalAnchors ?? []).map((a) => a.timestamp));
  }

  private recordVersion(version: NodeVersion): void {
    const list = this.versions.get(version.nodeId) ?? [];
    list.push(version);
    this.versions.set(version.nodeId, list);
    this.versionIds.set(version.versionId, version);
  }

  async addNode(input: NewMemoryNode): Promise<MemoryNode> {
    const node = canonicalNew(input);
    const now = new Date().toISOString();
    const full: MemoryNode = {
      ...node,
      nodeId: newNodeId(),
      temporalAnchors: [{ timestamp: now, event: "created" }],
      // Valid-time defaults: fact is true from creation, open-ended.
      validFrom: node.validFrom ?? now,
      validTo: node.validTo ?? null,
    };
    this.nodes.set(full.nodeId, copy(full));
    return copy(full);
  }

  async listNodes(): Promise<MemoryNode[]> {
    return [...this.nodes.values()].sort((a, b) => compareRecency(b, a)).map(copy);
  }

  /**
   * The whole graph as one state — nodes and edges together, with no `await`
   * between them, so a write cannot land in the middle of an export and produce
   * a graph that never existed (Astra R6, 2026-09-18).
   */
  async snapshot(): Promise<GraphSnapshot> {
    return {
      nodes: [...this.nodes.values()].sort((a, b) => compareRecency(b, a)).map(copy),
      edges: [...this.edges.values()].map(copy),
    };
  }

  async history(nodeId: string): Promise<NodeVersion[]> {
    if (!this.nodes.has(nodeId)) return [];
    return copy(orderVersions(this.versions.get(nodeId) ?? []));
  }

  async getNodeAsOf(nodeId: string, asOf: string): Promise<AsOfFact | undefined> {
    const current = this.nodes.get(nodeId);
    if (current === undefined) return undefined;
    const { node, exact } = nodeAsOf(current, this.versions.get(nodeId) ?? [], asOf);
    return node === undefined ? undefined : { node: copy(node), exact };
  }

  async snapshotAsOf(asOf: string, options: AsOfOptions = {}): Promise<AsOfSnapshot> {
    return buildSnapshotAsOf([...this.nodes.values()], [...this.edges.values()], this.versions, asOf, options);
  }

  async historySnapshot(): Promise<GraphSnapshot & { versions: NodeVersion[] }> {
    return {
      nodes: [...this.nodes.values()].sort((a, b) => compareRecency(b, a)).map(copy),
      edges: [...this.edges.values()].map(copy),
      versions: [...this.versions.values()].flat().map(copy),
    };
  }

  async getNode(nodeId: string): Promise<MemoryNode | undefined> {
    const node = this.nodes.get(nodeId);
    return node === undefined ? undefined : copy(node);
  }

  async getNodes(nodeIds: readonly string[]): Promise<(MemoryNode | undefined)[]> {
    return nodeIds.map((id) => {
      const node = this.nodes.get(id);
      return node === undefined ? undefined : copy(node);
    });
  }

  async searchNodes(options: MemoryQueryOptions): Promise<MemoryNode[]> {
    let results = [...this.nodes.values()];

    if (options.memoryType !== undefined) {
      const types = Array.isArray(options.memoryType) ? options.memoryType : [options.memoryType];
      results = results.filter((n) => types.includes(n.memoryType));
    }
    if (options.privacyClassification?.length) {
      const allowed = options.privacyClassification;
      results = results.filter((n) => allowed.includes(n.privacyClassification));
    } else {
      // Governance boundary: Sealed nodes never surface unless explicitly requested.
      results = results.filter((n) => n.privacyClassification !== "Sealed");
    }
    if (options.retentionTier?.length) {
      const allowed = options.retentionTier;
      results = results.filter((n) => allowed.includes(n.retentionTier));
    } else {
      // Archived / PendingDeletion stay out of active context unless named.
      results = results.filter((n) => n.retentionTier !== "Archived" && n.retentionTier !== "PendingDeletion");
    }
    if (options.tags?.length) {
      const wanted = options.tags;
      results = results.filter((n) => {
        const tags = n.contextualMetadata["tags"];
        return Array.isArray(tags) && wanted.some((t) => (tags as unknown[]).includes(t));
      });
    }
    if (options.labels !== undefined) {
      const labels = options.labels;
      results = results.filter((n) => matchesLabels(n, labels));
    }
    if (options.minConfidence !== undefined) {
      const min = options.minConfidence;
      results = results.filter((n) => n.confidenceWeight >= min);
    }
    // Keyword matching as SQLite's FTS reads a query: any of its words, whole words,
    // case-insensitive; no usable words matches nothing. (FTS5 also folds diacritics;
    // this does not — "cafe" will not find "café" here.) This store used to match
    // the whole query as one substring, so "what is the wifi login" found nothing
    // here that SQLite found (Astra A10; Fable, 2026-09-15).
    let tokens: string[] | undefined;
    if (options.query !== undefined) {
      const words = queryTokens(options.query).map((t) => t.toLowerCase());
      if (words.length === 0) return [];
      tokens = words;
      results = results.filter((n) => mentionsAny(n.content.text, words));
    }
    if (options.validAt !== undefined) {
      const at = canonicalInstant(options.validAt, "validAt");
      // Valid-time window contains `at`: [validFrom, validTo) with null = open.
      results = results.filter((n) => n.validFrom <= at && (n.validTo === null || n.validTo > at));
    }

    const now = Date.now();
    const eff = new Map(results.map((n) => [n.nodeId, effectiveConfidence(n, now)]));
    // Relevance over the final matches: word share weighted by rarity among them.
    const scores = tokens === undefined ? undefined : visibleRelevance(results.map((n) => n.content.text), tokens);
    const relevance = scores === undefined ? undefined : new Map(results.map((n, i) => [n.nodeId, scores[i]!]));
    if (relevance !== undefined) {
      const rel = relevance;
      results.sort(
        (a, b) =>
          (rel.get(b.nodeId) ?? 0) - (rel.get(a.nodeId) ?? 0) ||
          (eff.get(b.nodeId) ?? 0) - (eff.get(a.nodeId) ?? 0) ||
          compareRecency(a, b),
      );
    } else {
      // The same tie-break the SQLite store uses (compareRecency): equal
      // confidence — every fact with decayRate 0 — resolves newest first, so
      // both stores answer a limited read with the same page. Insertion order
      // used to decide it here, which only looked right because this store
      // reads everything and never has a candidate pool.
      results.sort((a, b) => (eff.get(b.nodeId) ?? 0) - (eff.get(a.nodeId) ?? 0) || compareRecency(a, b));
    }

    if (options.after !== undefined) {
      // A cursor that is not in this list has nothing after it — the same answer
      // on every store, and on a governed handle for a cursor it hides.
      const idx = results.findIndex((n) => n.nodeId === options.after);
      results = idx < 0 ? [] : results.slice(idx + 1);
    }
    const limit = normaliseLimit(options.limit);
    if (limit !== undefined) results = results.slice(0, limit);
    return results.map(copy);
  }

  async updateNode(
    nodeId: string,
    patch: Parameters<MemoryStore["updateNode"]>[1],
    anchorEvent: Parameters<MemoryStore["updateNode"]>[2] = "modified",
  ): Promise<MemoryNode> {
    const existing = this.nodes.get(nodeId);
    if (!existing) throw new Error(`Memory node not found: ${nodeId}`);
    assertPatchMutable(patch);
    assertAnchorEvent(anchorEvent);
    const updated = this.applyUpdate(existing, canonicalPatch(patch), anchorEvent);
    // A source that stops being true retracts what was concluded from it, in
    // the same step (derived.ts). No await in here, so nothing interleaves.
    if (isInvalidation(existing, updated)) {
      const at = updated.temporalAnchors[updated.temporalAnchors.length - 1]!.timestamp;
      for (const r of retractionsFor(nodeId, updated.validTo!, [...this.nodes.values()])) {
        const d = this.nodes.get(r.nodeId)!;
        this.applyUpdate(d, { validTo: updated.validTo, contextualMetadata: { ...d.contextualMetadata, retraction: sourceRetraction(r.because, at) } }, "modified");
      }
    }
    return copy(updated);
  }

  async recordRecalls(nodeIds: readonly string[]): Promise<MemoryNode[]> {
    const out: MemoryNode[] = [];
    for (const nodeId of nodeIds) {
      const existing = this.nodes.get(nodeId);
      if (!existing) break;
      out.push(copy(this.applyUpdate(existing, {}, "recalled")));
    }
    return out;
  }

  /** One recorded change: anchor, version and the new state, no checks. */
  private applyUpdate(existing: MemoryNode, patch: Parameters<MemoryStore["updateNode"]>[1], anchorEvent: NonNullable<Parameters<MemoryStore["updateNode"]>[2]>): MemoryNode {
    if (anchorEvent === "recalled" && Object.keys(patch).length === 0) {
      const updated = incrementRecall(existing);
      this.nodes.set(existing.nodeId, updated);
      return updated;
    }
    const updated: MemoryNode = {
      ...copy(existing),
      ...copy(patch),
      temporalAnchors: [
        ...existing.temporalAnchors,
        { timestamp: this.stampFor(existing), event: anchorEvent },
      ],
    };
    const recordedAt = updated.temporalAnchors[updated.temporalAnchors.length - 1]!.timestamp;
    this.recordVersion({
      versionId: globalThis.crypto.randomUUID(),
      nodeId: existing.nodeId,
      recordedAt,
      event: anchorEvent,
      before: mutableState(existing),
      after: mutableState(updated),
    });
    this.nodes.set(existing.nodeId, updated);
    return updated;
  }

  async restoreNode(input: MemoryNode): Promise<void> {
    const canonical = canonicalNode(input);
    assertRestorable(canonical);
    let node = foldRecallAnchors(canonical);
    const existing = this.nodes.get(node.nodeId);
    assertRestorable(node, existing);
    node = preserveRecallAccounting(node, existing);
    if (existing !== undefined && !mutableStatesEqual(mutableState(existing), mutableState(node))) {
      this.recordVersion({
        versionId: globalThis.crypto.randomUUID(),
        nodeId: node.nodeId,
        recordedAt: this.stampFor(existing, node),
        event: "restored",
        before: mutableState(existing),
        after: mutableState(node),
      });
    }
    this.nodes.set(node.nodeId, copy(node));
  }

  async restoreVersion(input: NodeVersion): Promise<void> {
    const version = copy(input);
    assertVersion(version);
    const node = this.nodes.get(version.nodeId);
    if (node === undefined) throw new Error(`cannot restore version ${version.versionId}: node ${version.nodeId} does not exist`);
    assertVersionFitsNode(version, node);
    const found = this.versionIds.get(version.versionId);
    if (found !== undefined) {
      if (!versionsEqual(found, version)) throw new Error(`cannot restore version ${version.versionId}: that id already records a different change`);
      return;
    }
    // Rebuilt field by field, so nothing but the six documented fields is kept.
    this.recordVersion({
      versionId: version.versionId,
      nodeId: version.nodeId,
      recordedAt: version.recordedAt,
      event: version.event,
      before: version.before,
      after: version.after,
    });
  }

  /** Hydrate a version already validated when it was committed by a durable store. */
  loadStoredVersion(version: NodeVersion): void {
    assertVersion(version);
    if (!this.nodes.has(version.nodeId)) throw new Error(`stored version ${version.versionId} has no node`);
    if (this.versionIds.has(version.versionId)) throw new Error(`duplicate stored version ${version.versionId}`);
    this.recordVersion(copy(version));
  }

  /** The same referential rule SQLite's foreign keys enforce, so the stores agree. */
  private assertEndpoints(edge: Pick<MemoryEdge, "sourceNodeId" | "targetNodeId">): void {
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
      if (!this.nodes.has(id)) throw new Error(`edge endpoint not found: ${id}`);
    }
  }

  async restoreEdge(input: MemoryEdge): Promise<void> {
    const edge = canonicalEdge(input);
    if (edgeRestoreIsNoop(edge, this.edges.get(edge.edgeId))) return;
    this.assertEndpoints(edge);
    this.edges.set(edge.edgeId, structuredClone(edge));
  }

  async deleteNode(nodeId: string): Promise<void> {
    // Erased with everything concluded from it (derived.ts), in one step.
    for (const id of [nodeId, ...dependentsOf([nodeId], this.nodes.values())]) this.eraseOne(id);
  }

  private eraseOne(nodeId: string): void {
    this.nodes.delete(nodeId);
    for (const version of this.versions.get(nodeId) ?? []) this.versionIds.delete(version.versionId);
    this.versions.delete(nodeId);
    for (const [id, edge] of this.edges) {
      if (edge.sourceNodeId === nodeId || edge.targetNodeId === nodeId) {
        this.edges.delete(id);
      }
    }
    // Embeddings are derived from the node — drop them with it.
    for (const key of this.embeddings.keys()) {
      if (key.startsWith(`${nodeId}::`)) this.embeddings.delete(key);
    }
  }

  async addEdge(edge: Omit<MemoryEdge, "edgeId" | "createdAt">): Promise<MemoryEdge> {
    assertEdge(edge);
    this.assertEndpoints(edge);
    const full: MemoryEdge = {
      ...edge,
      edgeId: globalThis.crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.edges.set(full.edgeId, copy(full));
    return copy(full);
  }

  async getEdges(nodeId: string): Promise<MemoryEdge[]> {
    return [...this.edges.values()]
      .filter((e) => e.sourceNodeId === nodeId || e.targetNodeId === nodeId)
      .map(copy);
  }

  async deleteEdge(edgeId: string): Promise<void> {
    this.edges.delete(edgeId);
  }

  async setEmbedding(embedding: Omit<MemoryEmbedding, "createdAt">): Promise<MemoryEmbedding> {
    if (!this.nodes.has(embedding.nodeId)) throw new Error(`embedding node not found: ${embedding.nodeId}`);
    const full: MemoryEmbedding = { ...copy(embedding), createdAt: new Date().toISOString() };
    this.embeddings.set(`${full.nodeId}::${full.model}`, full);
    return copy(full);
  }

  async getEmbeddings(nodeId: string): Promise<MemoryEmbedding[]> {
    return [...this.embeddings.values()].filter((e) => e.nodeId === nodeId).map(copy);
  }

  async listEmbeddings(model: string): Promise<MemoryEmbedding[]> {
    return [...this.embeddings.values()].filter((e) => e.model === model).map(copy);
  }

  async deleteEmbeddings(nodeId: string, model?: string): Promise<void> {
    if (model !== undefined) {
      this.embeddings.delete(`${nodeId}::${model}`);
      return;
    }
    for (const key of this.embeddings.keys()) {
      if (key.startsWith(`${nodeId}::`)) this.embeddings.delete(key);
    }
  }

  /** Convenience for tests/callers — number of nodes held. */
  get size(): number {
    return this.nodes.size;
  }
}
