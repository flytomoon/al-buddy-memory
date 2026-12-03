import { describe, expect, it, vi } from "vitest";
import * as embeddings from "./embedder.js";
import { HybridRetriever, type RecallOptions } from "./hybrid-retriever.js";
import { InMemoryStore } from "./in-memory-store.js";
import { makeNode } from "./memory-store-conformance.spec.js";

const direction = Array.from({ length: 32 }, (_, i) => (i + 1) / 32);
const opposite = direction.map((x) => -x);
const embedder = new embeddings.FakeEmbedder("test", direction.length, (text) =>
  text.startsWith("Distant") ? opposite : direction,
);

async function fixture() {
  const store = new InMemoryStore();
  const put = async (fields: Parameters<typeof makeNode>[0], vector = direction) => {
    const node = await store.addNode(makeNode(fields));
    await store.setEmbedding({
      nodeId: node.nodeId, model: embedder.model, modelVersion: embedder.modelVersion,
      dimensions: embedder.dimensions, metric: "cosine", vector,
    });
    return node.nodeId;
  };
  for (let i = 0; i < 2048; i += 1) {
    await put({ content: { text: `Distant ${i}` }, contextualMetadata: { tags: ["other"] } }, opposite);
  }
  return { store, put };
}

describe("FlyHash vector recall", () => {
  it("narrows cosine scoring, while default and explicit exact scan every vector", async () => {
    const { store, put } = await fixture();
    const weaker = await put({ content: { text: "weaker" }, confidenceWeight: 1 }, direction.map((x, i) => x + (i === 0 ? 0.01 : 0)));
    const nearest = await put({ content: { text: "nearest" }, confidenceWeight: 0.5 });
    const search = { limit: 2, candidates: 2 };
    const cosine = vi.spyOn(embeddings, "cosineSimilarity");
    try {
      for (const retriever of [new HybridRetriever(store, embedder), new HybridRetriever(store, embedder, { vectorSearch: "exact" })]) {
        cosine.mockClear();
        expect((await retriever.recall("query", search)).map((n) => n.nodeId)).toEqual([nearest, weaker]);
        expect(cosine).toHaveBeenCalledTimes(2050);
      }
      const approximate = new HybridRetriever(store, embedder, { vectorSearch: "flyhash" });
      cosine.mockClear();
      expect((await approximate.recall("query", search)).map((n) => n.nodeId)).toEqual([nearest, weaker]);
      expect(cosine).toHaveBeenCalledTimes(2);
      cosine.mockClear();
      expect((await approximate.findDuplicate("query"))?.nodeId).toBe(nearest);
      expect(cosine).toHaveBeenCalledTimes(2050);
    } finally {
      cosine.mockRestore();
    }
  });

  it("applies live scope to hashed matches and falls back when the scoped pool underfills", async () => {
    const { store, put } = await fixture();
    const wanted = { memoryType: "Experience", contextualMetadata: { tags: ["wanted"] }, privacyClassification: "Private" } as const;
    const eligible = await put(wanted);
    const scope: RecallOptions = { memoryType: "Experience", tags: ["wanted"], minConfidence: 0.5, privacyClassification: ["Private"] };
    await put({ ...wanted, memoryType: "Skill" });
    await put({ ...wanted, contextualMetadata: { tags: ["wrong"] } });
    await put({ ...wanted, confidenceWeight: 0.1 });
    await put({ ...wanted, privacyClassification: "Sealed" });
    const distant = await put({ ...wanted }, opposite);
    const approximate = new HybridRetriever(store, embedder, { vectorSearch: "flyhash" });
    const cosine = vi.spyOn(embeddings, "cosineSimilarity");
    try {
      expect((await approximate.recall("query", { ...scope, candidates: 1 })).map((n) => n.nodeId)).toEqual([eligible]);
      expect(cosine).toHaveBeenCalledTimes(5);
      await store.updateNode(eligible, { privacyClassification: "Sealed" });
      expect((await approximate.recall("query", { ...scope, candidates: 1 })).map((n) => n.nodeId)).toEqual([distant]);
    } finally {
      cosine.mockRestore();
    }
  });

  it("refreshes the index after a recall overlaps an embedding write", async () => {
    const { store, put } = await fixture();
    const weak = await put({ content: { text: "weak match" } }, direction.map((x, i) => x + (i === 0 ? 0.02 : 0)));
    const current = await store.addNode(makeNode({ content: { text: "fresh match" } }));
    const retriever = new HybridRetriever(store, embedder, { vectorSearch: "flyhash" });
    const search = { candidates: 1, limit: 1 };
    expect((await retriever.recall("query", search))[0]?.nodeId).toBe(weak);

    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const setEmbedding = store.setEmbedding.bind(store);
    const write = vi.spyOn(store, "setEmbedding").mockImplementationOnce(async (embedding) => {
      start();
      await paused;
      return setEmbedding(embedding);
    });
    const indexing = retriever.indexNode(current);
    try {
      await started;
      expect((await retriever.recall("query", search))[0]?.nodeId).toBe(weak);
    } finally {
      release();
      await indexing;
      write.mockRestore();
    }
    expect((await retriever.recall("query", search))[0]?.nodeId).toBe(current.nodeId);
  });
});
