import { describe, expect, it } from "vitest";
import { consolidate, explainFact, InMemoryStore, quarantineOrigin, SqliteMemoryStore, verifyDerived, withOrigin } from "./index.js";
import { makeDerived } from "./derived-conformance.spec.js";
import { makeNode } from "./memory-store-conformance.spec.js";
import { govern } from "./governance/governed-store.js";
import { MemoryAudit } from "./governance/audit.js";
import { personalDefaults } from "./governance/samples.js";
import type { MemoryStore } from "./types/memory.js";

const origin = { agent: "importer", app: "calendar" };
const raw = () => makeNode({ content: { text: "The train leaves at noon." }, contextualMetadata: withOrigin({}, origin) });
const pass = { since: "2000-01-01", model: "test", propose: async () => [] };

describe.each([
  ["memory", () => new InMemoryStore()],
  ["SQLite", () => new SqliteMemoryStore(":memory:")],
] as const)("quarantineOrigin on %s", (_label, create) => {
  it("withdraws a source across tiers and traces shared and transitive conclusions once", async () => {
    const store: MemoryStore = create();
    const first = await store.addNode(raw());
    const second = await store.addNode(makeNode({
      ...raw(), retentionTier: "Archived", privacyClassification: "Sealed", validTo: "2099-01-01",
    }));
    const other = await store.addNode(makeNode({ contextualMetadata: withOrigin({}, { ...origin, app: "notes" }) }));
    const clean = await store.addNode(makeDerived([other.nodeId]));
    const shared = await store.addNode(makeDerived([first.nodeId, second.nodeId, other.nodeId]));
    const indirect = await store.addNode(makeDerived([shared.nodeId]));
    const prior = await store.addNode(makeNode({ ...raw(), validTo: "2001-01-01" }));
    const at = new Date("2050-01-01");
    const trace = await quarantineOrigin(store, origin, { now: () => at, reason: "Incorrect timetable" });
    expect(trace.map((entry) => entry.nodeId).sort()).toEqual(
      [first.nodeId, second.nodeId, shared.nodeId, indirect.nodeId].sort(),
    );
    for (const entry of trace) {
      const explanation = await explainFact(store, entry.nodeId, { now: () => at });
      expect(explanation?.validity).toMatchObject({
        current: false, validTo: at.toISOString(), retraction: { reason: entry.reason },
      });
      expect(entry.reason).toBeTruthy();
    }
    expect(trace.find((entry) => entry.nodeId === first.nodeId)?.reason).toContain("Incorrect timetable");
    expect(trace.find((entry) => entry.nodeId === indirect.nodeId)?.reason).toContain(shared.nodeId);
    expect(await explainFact(store, first.nodeId)).toMatchObject({
      fact: { text: first.content.text, origin }, history: { versions: 1 },
    });
    expect(await store.getNode(prior.nodeId)).toEqual(prior);
    expect(await store.getNode(other.nodeId)).toEqual(other);
    expect(await store.getNode(clean.nodeId)).toEqual(clean);
    expect(await quarantineOrigin(store, origin, { now: () => at })).toEqual([]);
  });
});

it("withdraws a correctly quoted conclusion and keeps its evidence available for review", async () => {
  const store = new InMemoryStore();
  const source = await store.addNode(raw());
  const result = await consolidate(store, {
    ...pass,
    propose: async () => [{
      text: "Leave before noon", sourceNodeIds: [source.nodeId],
      evidence: [{ nodeId: source.nodeId, quote: "noon" }],
    }],
  });
  const [id] = result.derivedNodeIds;
  expect(await verifyDerived(store)).toMatchObject({ checked: 1, retracted: [] });
  await quarantineOrigin(store, origin);
  expect(await explainFact(store, id!)).toMatchObject({
    validity: { current: false, retraction: { by: "invalidation" } },
    derived: { evidence: [{ nodeId: source.nodeId, quote: "noon", holds: true }] },
  });
});

it("reaches conclusions when a source already has a scheduled end or was imported as retired", async () => {
  const store = new InMemoryStore();
  const scheduled = await store.addNode({ ...raw(), validTo: "2099-01-01" });
  const retired = await store.addNode({ ...raw(), validTo: "2001-01-01" });
  const first = await store.addNode(makeDerived([scheduled.nodeId]));
  const second = await store.addNode(makeDerived([retired.nodeId]));
  const trace = await quarantineOrigin(store, { app: origin.app });
  expect(trace.map(({ nodeId }) => nodeId).sort()).toEqual([scheduled.nodeId, first.nodeId, second.nodeId].sort());
  expect(await store.getNode(retired.nodeId)).toEqual(retired);
  for (const conclusion of [first, second]) {
    expect((await explainFact(store, conclusion.nodeId))?.validity.current).toBe(false);
  }
});

it("serializes overlapping calls and preserves the first receipt", async () => {
  const store = new InMemoryStore();
  const source = await store.addNode(raw());
  const [first, second] = await Promise.all([
    quarantineOrigin(store, origin, { reason: "Wrong date" }),
    quarantineOrigin(store, origin, { reason: "Duplicate request" }),
  ]);
  expect(first).toEqual([{ nodeId: source.nodeId, reason: "Wrong date" }]);
  expect(second).toEqual([]);
  expect(await store.history(source.nodeId)).toHaveLength(1);
});

it("surfaces a partial failure and retries only the remaining source", async () => {
  const store = new InMemoryStore();
  await store.addNode(raw());
  await store.addNode(raw());
  const [first, second] = await store.listNodes();
  const update = store.updateNode.bind(store);
  store.updateNode = async (id, patch, event) => {
    if (id === second!.nodeId) throw new Error("write refused");
    return update(id, patch, event);
  };
  await expect(quarantineOrigin(store, origin)).rejects.toThrow("write refused");
  expect(await store.getNode(second!.nodeId)).toEqual(second);
  store.updateNode = update;
  expect(await quarantineOrigin(store, origin)).toEqual([expect.objectContaining({ nodeId: second!.nodeId })]);
  expect(await store.history(first!.nodeId)).toHaveLength(1);
});

it("rejects ambiguous selectors before writing and never matches a retirement or a claimed model", async () => {
  const store = new InMemoryStore();
  const source = await store.addNode(raw());
  const other = await store.addNode(makeNode({ contextualMetadata: {
    retiredBy: origin, origin: { modelClaimed: "importer" },
  } }));
  for (const invalid of [{}, { agent: " " }, { app: "calendar", typo: "importer" }, { modelClaimed: "importer" }]) {
    await expect(quarantineOrigin(store, invalid)).rejects.toThrow(/origin/i);
  }
  expect(await store.getNode(source.nodeId)).toEqual(source);
  expect(await quarantineOrigin(store, "importer")).toEqual([expect.objectContaining({ nodeId: source.nodeId })]);
  expect(await store.getNode(other.nodeId)).toEqual(other);
});

it("keeps quarantined raw out of consolidation even if a proposal was already in flight", async () => {
  const store = new InMemoryStore();
  const source = await store.addNode(raw());
  const report = await consolidate(store, {
    ...pass,
    propose: async () => {
      await quarantineOrigin(store, origin);
      return [{
        text: "Leave before noon", sourceNodeIds: [source.nodeId],
        evidence: [{ nodeId: source.nodeId, quote: "noon" }],
      }];
    },
  });
  expect(report.written).toBe(0);
  expect(report.refused[0]?.why).toContain("quarantined");
  expect((await consolidate(store, pass)).read).toBe(0);
  expect(await store.searchNodes({ validAt: "2050-01-01" })).toEqual([]);
});

it("propagates policy refusals and never reports a hidden conclusion", async () => {
  const inner = new InMemoryStore();
  const source = await inner.addNode(raw());
  const hidden = await inner.addNode(makeDerived([source.nodeId], { privacyClassification: "Sealed" }));
  const handle = (locked: boolean) => govern(inner, {
    context: () => ({ actor: locked ? "guest" : "owner" }), audit: new MemoryAudit(),
    policies: [personalDefaults({ owner: "owner" }), {
      name: "hide-sealed", beforeRead: (node) => node.privacyClassification === "Sealed" ? null : node,
    }],
  });
  await expect(quarantineOrigin(handle(true), origin)).rejects.toThrow(/not the owner/);
  expect(await inner.getNode(source.nodeId)).toEqual(source);
  const trace = await quarantineOrigin(handle(false), origin);
  expect(trace.map((entry) => entry.nodeId)).toEqual([source.nodeId]);
  expect((await inner.getNode(hidden.nodeId))?.validTo).not.toBeNull();
});
