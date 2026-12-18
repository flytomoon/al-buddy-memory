import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { gaugeStore } from "./gauge.js";
import { HybridRetriever } from "./hybrid-retriever.js";
import { InMemoryStore } from "./in-memory-store.js";
import { SqliteMemoryStore } from "./sqlite-memory-store.js";
import { makeNode } from "./memory-store-conformance.spec.js";
import { mutableState } from "./history.js";
import { effectiveConfidence } from "./decay.js";
import { foldRecallAnchors, recallCount, RecallRecordingError, recordRecallHits } from "./access.js";
import { govern, exportView } from "./governance/governed-store.js";
import type { MemoryStore } from "./types/memory.js";

describe.each([
  ["memory", () => new InMemoryStore()],
  ["sqlite", () => new SqliteMemoryStore(":memory:")],
] as [string, () => MemoryStore][])("recall hit recording (%s)", (_label, make) => {
  it("counts two concurrent reads without losing either event", async () => {
    const store = make();
    const node = await store.addNode(makeNode({ content: { text: "release status" } }));
    await Promise.all([recordRecallHits(store, [node]), recordRecallHits(store, [node])]);
    expect(recallCount((await store.getNode(node.nodeId))!)).toBe(2);
  });

  it("stores fifty recalls without growing the fact history", async () => {
    const store = make();
    const node = await store.addNode(makeNode());
    for (let i = 0; i < 50; i++) await recordRecallHits(store, [node]);
    const saved = (await store.getNode(node.nodeId))!;
    expect(saved.recallCount).toBe(50);
    expect(saved.lastRecalledAt).toBeDefined();
    expect(saved.temporalAnchors).toEqual(node.temporalAnchors);
    const legacy = { ...node, temporalAnchors: [...node.temporalAnchors,
      ...Array.from({ length: 50 }, () => ({ event: "recalled" as const, timestamp: saved.lastRecalledAt! }))] };
    expect(effectiveConfidence(saved, Date.parse(node.validFrom) + 86400000)).toBe(effectiveConfidence(legacy, Date.parse(node.validFrom) + 86400000));
    expect(foldRecallAnchors(legacy)).toEqual(saved);
    const restored = make();
    await restored.restoreNode(legacy);
    expect(await restored.getNode(node.nodeId)).toEqual(saved);
    const historical = restored as InMemoryStore;
    const version = { versionId: crypto.randomUUID(), nodeId: node.nodeId,
      recordedAt: saved.lastRecalledAt!, event: "recalled" as const,
      before: mutableState(node), after: mutableState(node) };
    await historical.restoreVersion(version);
    expect(await historical.history(node.nodeId)).toEqual([version]);
    expect((await historical.getNodeAsOf(node.nodeId, node.temporalAnchors[0]!.timestamp))?.exact).toBe(true);
    await recordRecallHits(restored, [saved]);
    expect(recallCount((await restored.getNode(node.nodeId))!)).toBe(51);
    expect(await (store as InMemoryStore).history(node.nodeId)).toEqual([]);
  });

  it("reports attempted and succeeded writes when a hit cannot be recorded", async () => {
    const store = make();
    const node = await store.addNode(makeNode());
    await expect(recordRecallHits(store, [node, { ...node, nodeId: "missing" }])).rejects.toMatchObject({
      name: "Error",
      message: "recall hit recording failed: attempted 2, succeeded 1",
    } satisfies Partial<RecallRecordingError>);
    expect(recallCount((await store.getNode(node.nodeId))!)).toBe(1);
  });
});

it("folds an existing SQLite anchor trail on read and persists the counter on write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-counter-"));
  try {
    const path = join(dir, "memory.db");
    const store = new SqliteMemoryStore(path);
    const node = await store.addNode(makeNode());
    store.close();
    const raw = new Database(path);
    const recalled = { event: "recalled", timestamp: node.validFrom };
    raw.prepare("UPDATE memory_nodes SET temporal_anchors = ? WHERE node_id = ?")
      .run(JSON.stringify([...node.temporalAnchors, recalled, recalled]), node.nodeId);
    raw.close();
    const reopened = new SqliteMemoryStore(path);
    try {
      expect(recallCount((await reopened.getNode(node.nodeId))!)).toBe(2);
      await recordRecallHits(reopened, [node]);
      expect((await reopened.getNode(node.nodeId))!.recallCount).toBe(3);
      expect(await reopened.history(node.nodeId)).toEqual([]);
    } finally {
      reopened.close();
    }
    const saved = new Database(path, { readonly: true });
    try {
      expect(saved.prepare("SELECT recall_count, temporal_anchors FROM memory_nodes WHERE node_id = ?").get(node.nodeId))
        .toEqual({ recall_count: 3, temporal_anchors: JSON.stringify(node.temporalAnchors) });
    } finally {
      saved.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a reader can record an access without permission to edit the fact", async () => {
  const inner = new InMemoryStore();
  const node = await inner.addNode(makeNode());
  const reader = govern(inner, {
    policies: [{ name: "read-only", beforeUpdate: () => { throw new Error("edits denied"); } }],
    context: () => ({ actor: "reader" }),
  });
  expect((await recordRecallHits(reader, [node]))[0]!.temporalAnchors.some((a) => a.event === "recalled")).toBe(false);
  expect(recallCount((await inner.getNode(node.nodeId))!)).toBe(1);
  await expect(reader.updateNode(node.nodeId, {}, "modified")).rejects.toThrow("edits denied");
  const exportOnly = exportView(inner, { policies: [], context: () => ({ actor: "reader" }) });
  await expect(recordRecallHits(exportOnly, [node])).rejects.toMatchObject({
    message: "recall hit recording failed: attempted 1, succeeded 0",
    cause: expect.objectContaining({ message: "exportView is read-only" }),
  });
});

describe("recall write cost", () => {
  const seed = async (store: MemoryStore, n: number) => {
    for (let i = 0; i < n; i++) await store.addNode(makeNode({ content: { text: `sourdough note ${i}` } }));
  };

  it("one recall is one write transaction, however many records it returns", async () => {
    const store = new SqliteMemoryStore(":memory:");
    await seed(store, 8);
    const perRecord = vi.spyOn(store, "updateNode");
    const transactions = vi.spyOn(store as unknown as { mutation: (body: () => unknown) => unknown }, "mutation");
    const hits = await new HybridRetriever(store, undefined, { recordAccess: true }).recall("sourdough", { limit: 8 });
    expect(hits).toHaveLength(8);
    expect(perRecord).not.toHaveBeenCalled();
    expect(transactions).toHaveBeenCalledTimes(1);
    for (const hit of hits) expect(recallCount((await store.getNode(hit.nodeId))!)).toBe(1);
    store.close();
  });

  it("a governed recall records every hit in one audited write", async () => {
    const inner = new InMemoryStore();
    await seed(inner, 5);
    const perRecord = vi.spyOn(inner, "updateNode");
    const batch = vi.spyOn(inner, "recordRecalls");
    const hits = await new HybridRetriever(govern(inner, { policies: [], context: () => ({ actor: "reader" }) }), undefined, { recordAccess: true }).recall("sourdough", { limit: 5 });
    expect(hits).toHaveLength(5);
    expect(perRecord).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("a store without the batch method still records each hit", async () => {
    const inner = new InMemoryStore();
    const node = await inner.addNode(makeNode());
    const plain = Object.assign(Object.create(inner) as MemoryStore, { recordRecalls: undefined });
    await recordRecallHits(plain, [node]);
    expect(recallCount((await inner.getNode(node.nodeId))!)).toBe(1);
  });

  it("the gauge records no access on the store it is timing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gauge-writes-"));
    try {
      const path = join(dir, "g.db");
      const store = new SqliteMemoryStore(path);
      await seed(store, 12);
      store.close();
      const state = () => {
        const db = new Database(path, { readonly: true });
        try {
          return db.prepare("SELECT (SELECT count(*) FROM node_versions) AS versions, (SELECT group_concat(temporal_anchors) FROM memory_nodes) AS anchors").get();
        } finally {
          db.close();
        }
      };
      const before = state();
      await gaugeStore(path, { queries: ["sourdough"] });
      expect(state()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recall is a read unless a host asks to record (review 2026-11-17 § 4.2)", () => {
  it("the retriever writes nothing by default, on SQLite", async () => {
    const store = new SqliteMemoryStore(":memory:");
    for (let i = 0; i < 4; i++) await store.addNode(makeNode({ content: { text: `sourdough note ${i}` } }));
    const transactions = vi.spyOn(store as unknown as { mutation: (body: () => unknown) => unknown }, "mutation");
    const hits = await new HybridRetriever(store).recall("sourdough", { limit: 4 });
    expect(hits).toHaveLength(4);
    expect(transactions).not.toHaveBeenCalled();
    for (const hit of hits) expect(recallCount((await store.getNode(hit.nodeId))!)).toBe(0);
    store.close();
  });

  it("a governed batch names the real cause and writes nothing when one id fails", async () => {
    const inner = new InMemoryStore();
    const seen = await inner.addNode(makeNode({ content: { text: "visible" } }));
    const hidden = await inner.addNode(makeNode({ content: { text: "hidden" } }));
    const refusing = govern(inner, {
      policies: [{
        name: "offline",
        beforeRead: (n) => {
          if (n.nodeId === hidden.nodeId) throw new Error("policy store offline");
          return n;
        },
      }],
      context: () => ({ actor: "reader" }),
    });
    await expect(recordRecallHits(refusing, [seen, hidden])).rejects.toMatchObject({
      message: "recall hit recording failed: attempted 2, succeeded 0",
      cause: expect.objectContaining({ message: "policy store offline" }),
    });
    expect(recallCount((await inner.getNode(seen.nodeId))!)).toBe(0);
    const hiding = govern(inner, {
      policies: [{ name: "hide", beforeRead: (n) => (n.nodeId === hidden.nodeId ? null : n) }],
      context: () => ({ actor: "reader" }),
    });
    await expect(recordRecallHits(hiding, [seen, hidden])).rejects.toMatchObject({
      cause: expect.objectContaining({ message: `Memory node not found: ${hidden.nodeId}` }),
    });
    expect(recallCount((await inner.getNode(seen.nodeId))!)).toBe(0);
  });
});
