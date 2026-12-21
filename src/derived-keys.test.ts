import { afterEach, describe, expect, it, vi } from "vitest";
import { recallCount } from "./access.js";
import { DERIVED_KEY, recordDerivedKey } from "./derived-keys.js";
import { FakeEmbedder } from "./embedder.js";
import { HybridRetriever } from "./hybrid-retriever.js";
import { InMemoryStore } from "./in-memory-store.js";
import { isUntrustedTagged, renderMemoryBlock } from "./memory-block.js";
import { makeNode } from "./memory-store-conformance.spec.js";
import { FakeReranker } from "./reranker.js";
import { SqliteMemoryStore } from "./sqlite-memory-store.js";
import type { MemoryStore, NewMemoryNode } from "./types/memory.js";

const start = "2025-01-01T00:00:00.000Z";
const end = "2025-07-01T00:00:00.000Z";

function rawNode(overrides: Partial<NewMemoryNode> = {}): NewMemoryNode {
  return makeNode({
    memoryType: "Conversation",
    content: { text: "We moved to\nKyoto last April. The entire round is preserved." },
    validFrom: start,
    ...overrides,
  });
}

function keyFor(store: MemoryStore, sourceNodeId: string, text = "relocation") {
  return recordDerivedKey(store, { sourceNodeId, text, quote: "moved to Kyoto" });
}

describe.each(["memory", "sqlite"])("derived search keys (%s)", (backend) => {
  let store: MemoryStore;
  function open(): MemoryStore {
    store = backend === "sqlite" ? new SqliteMemoryStore(":memory:") : new InMemoryStore();
    return store;
  }

  afterEach(() => {
    if (store instanceof SqliteMemoryStore) store.close();
  });

  it("indexes alternate words, returns the complete raw round and records recall on it", async () => {
    const store = open();
    const raw = await store.addNode(rawNode({
      privacyClassification: "Sensitive",
      contextualMetadata: { tags: ["group:travel"], owner: "owner-a" },
    }));
    const key = await keyFor(store, raw.nodeId);
    expect(key).toMatchObject({
      provenance: "AIInferred",
      content: { text: "relocation" },
      contextualMetadata: {
        [DERIVED_KEY]: true, derivedFrom: [raw.nodeId],
        evidence: [{ nodeId: raw.nodeId, quote: "moved to Kyoto" }],
        tags: ["group:travel"], owner: "owner-a",
      },
      privacyClassification: raw.privacyClassification,
      retentionTier: raw.retentionTier,
      memoryType: raw.memoryType,
      encryptionKeyRef: raw.encryptionKeyRef,
      validFrom: start,
      validTo: null,
    });
    // The raw round has no occurrence of the query. The key supplies the hit.
    expect((await store.searchNodes({ query: "relocation" })).map((n) => n.nodeId)).toEqual([key.nodeId]);
    const hits = await new HybridRetriever(store, undefined, { recordAccess: true }).recall("relocation", {
      tags: ["group:travel"], labels: { label: "owner", in: ["owner-a"] },
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ nodeId: raw.nodeId, content: raw.content });
    expect(recallCount((await store.getNode(raw.nodeId))!)).toBe(1);
    expect(recallCount((await store.getNode(key.nodeId))!)).toBe(0);
  });

  it("refuses absent, empty or unsupported evidence before writing", async () => {
    const store = open();
    const raw = await store.addNode(rawNode());
    await expect(recordDerivedKey(store, { sourceNodeId: raw.nodeId, text: "relocation", quote: "moved to Tokyo" })).rejects.toThrow("quote not found");
    await expect(recordDerivedKey(store, { sourceNodeId: raw.nodeId, text: "relocation", quote: "  " })).rejects.toThrow("quote must not be empty");
    await expect(keyFor(store, "missing")).rejects.toThrow("available raw node");
    expect(await store.listNodes()).toEqual([raw]);
    const key = await keyFor(store, raw.nodeId);
    await expect(recordDerivedKey(store, { sourceNodeId: key.nodeId, text: "second key", quote: "relocation" })).rejects.toThrow("available raw node");
  });

  it("retracts a key with its source, retains history and erases it through the existing cascade", async () => {
    const store = open();
    const raw = await store.addNode(rawNode());
    const key = await keyFor(store, raw.nodeId);
    const retriever = new HybridRetriever(store);
    await store.updateNode(raw.nodeId, { validTo: end });
    expect(await store.getNode(key.nodeId)).toMatchObject({
      validTo: end, content: key.content,
      contextualMetadata: { retraction: { by: "invalidation", reason: `a source stopped being true: ${raw.nodeId}` } },
    });
    expect(await retriever.recall("relocation", { validAt: end })).toEqual([]);
    expect((await retriever.recall("relocation", { validAt: start })).map((n) => n.nodeId)).toEqual([raw.nodeId]);
    await store.updateNode(raw.nodeId, { validTo: null });
    expect(await retriever.recall("relocation", { validAt: end })).toEqual([]);
    await store.deleteNode(raw.nodeId);
    expect(await store.getNode(key.nodeId)).toBeUndefined();
  });

  it("preserves a source's already closed interval when indexing historical text", async () => {
    const store = open();
    const raw = await store.addNode(rawNode({ validTo: end }));
    const key = await keyFor(store, raw.nodeId);
    expect(key.validTo).toBe(end);
    const retriever = new HybridRetriever(store);
    expect(await retriever.recall("relocation", { validAt: end })).toEqual([]);
    expect(await retriever.recall("relocation", { validAt: start })).toEqual([raw]);
  });

  it("carries the untrusted tag and drops tagged key hits before returning their source", async () => {
    const store = open();
    const raw = await store.addNode(rawNode({ contextualMetadata: { untrustedSources: ["web"] } }));
    const key = await keyFor(store, raw.nodeId);
    expect(key.contextualMetadata["untrustedSources"]).toEqual(["web"]);
    expect(isUntrustedTagged(key)).toBe(true);
    expect(await new HybridRetriever(store).recall("relocation")).toEqual([]);
    expect(await renderMemoryBlock(store, "travel")).not.toContain("relocation");
    // Explicit confirmation of the raw source does not clear the key's own tag.
    await store.updateNode(raw.nodeId, { contextualMetadata: {} });
    expect(await new HybridRetriever(store).recall("relocation")).toEqual([]);
    expect((await new HybridRetriever(store).recall("Kyoto")).map((n) => n.nodeId)).toEqual([raw.nodeId]);
  });

  it("fills the keyword pool with distinct raw hits when several keys point to one source", async () => {
    const store = open();
    const raw = await store.addNode(rawNode());
    const other = await store.addNode(rawNode({ content: { text: "We moved to Kyoto again." }, confidenceWeight: 0.2 }));
    const otherKey = await keyFor(store, other.nodeId);
    await keyFor(store, raw.nodeId);
    await keyFor(store, raw.nodeId);
    await keyFor(store, raw.nodeId);
    expect((await store.searchNodes({ query: "relocation", limit: 2 })).map((n) => n.nodeId)).not.toContain(otherKey.nodeId);
    expect((await new HybridRetriever(store).recall("relocation", { candidates: 2, limit: 2 })).map((n) => n.nodeId)).toEqual([raw.nodeId, other.nodeId]);
    expect(await renderMemoryBlock(store, "travel")).not.toContain("relocation");
  });
});

describe("derived key resolution", () => {
  it("fuses expanded keyword hits by raw identity and gives the reranker only raw text", async () => {
    const store = new InMemoryStore();
    const raw = await store.addNode(rawNode());
    await keyFor(store, raw.nodeId, "relocation Kyoto");
    await keyFor(store, raw.nodeId);
    const score = vi.fn(() => 1);
    const retriever = new HybridRetriever(store, undefined, { reranker: new FakeReranker("raw-only", score) });
    const query = "relocation Kyoto";
    expect(await retriever.recall(query, { expand: true })).toEqual([raw]);
    expect(score).toHaveBeenCalledExactlyOnceWith(query, raw.content.text);
  });

  it("rechecks source scope, trust, and evidence for stale or imported keys", async () => {
    const store = new InMemoryStore();
    const raw = await store.addNode(rawNode({ contextualMetadata: { owner: "a" } }));
    const key = await keyFor(store, raw.nodeId);
    const retriever = new HybridRetriever(store);
    await store.updateNode(raw.nodeId, { privacyClassification: "Sealed" });
    expect(await retriever.recall("relocation")).toEqual([]);
    await store.updateNode(raw.nodeId, { privacyClassification: "Private", contextualMetadata: { owner: "b" } });
    expect(await retriever.recall("relocation", { labels: { label: "owner", in: ["a"] } })).toEqual([]);
    await store.updateNode(raw.nodeId, { contextualMetadata: { untrustedSources: ["web"] } });
    expect(await retriever.recall("relocation")).toEqual([]);
    await store.updateNode(raw.nodeId, { contextualMetadata: {} });
    await store.updateNode(key.nodeId, { contextualMetadata: { ...key.contextualMetadata, evidence: [{ nodeId: raw.nodeId, quote: "invented" }] } });
    expect(await retriever.recall("relocation")).toEqual([]);
    await store.updateNode(key.nodeId, { contextualMetadata: { ...key.contextualMetadata, derivedFrom: ["missing"], evidence: [{ nodeId: "missing", quote: "moved to Kyoto" }] } });
    expect(await retriever.recall("relocation")).toEqual([]);
  });

  it("uses indexed vector keys for raw recall but excludes them from duplicate detection", async () => {
    const store = new InMemoryStore();
    const raw = await store.addNode(rawNode());
    const key = await keyFor(store, raw.nodeId);
    const embedder = new FakeEmbedder("key-tests", 2, () => [1, 0]);
    const retriever = new HybridRetriever(store, embedder);
    await retriever.indexNode(key);
    expect(await retriever.recall("moving house", { candidates: 1, limit: 1 })).toEqual([raw]);
    expect(await retriever.findDuplicate("moving house")).toBeUndefined();
    // A cached vector for a retracted key must still respect current validity.
    await store.updateNode(raw.nodeId, { validTo: end });
    expect(await retriever.recall("moving house")).toEqual([]);
  });

  it("filters untrusted vector key hits and fills the vector pool with distinct raw sources", async () => {
    const store = new InMemoryStore();
    const tagged = await store.addNode(rawNode({ contextualMetadata: { untrustedSources: ["web"] } }));
    const raw = await store.addNode(rawNode());
    const other = await store.addNode(rawNode({ content: { text: "We moved to Kyoto in May." } }));
    const embedder = new FakeEmbedder("key-tests", 2, () => [1, 0]);
    const retriever = new HybridRetriever(store, embedder);
    for (const source of [tagged, raw, raw, raw, other]) await retriever.indexNode(await keyFor(store, source.nodeId));
    const hits = await retriever.recall("moving house", { candidates: 2, limit: 2 });
    expect(hits.map((n) => n.nodeId).sort()).toEqual([raw.nodeId, other.nodeId].sort());
  });

  it("propagates source lookup failures during recording and recall", async () => {
    const store = new InMemoryStore();
    const raw = await store.addNode(rawNode());
    await keyFor(store, raw.nodeId);
    vi.spyOn(store, "getNode").mockRejectedValue(new Error("store unavailable"));
    await expect(keyFor(store, raw.nodeId)).rejects.toThrow("store unavailable");
    await expect(new HybridRetriever(store).recall("relocation")).rejects.toThrow("store unavailable");
  });
});
