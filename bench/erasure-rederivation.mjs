// Usage: npm run build && node bench/erasure-rederivation.mjs
// Synthetic, model-free check of value recovery after governed erasure.
import { InMemoryStore, MemoryAudit, govern, personalDefaults } from "../dist/index.js";

const value = "Cedar 47";
const selector = { label: "subject", equals: "erase-me" };
const base = {
  provenance: "UserInput", encryptionKeyRef: "bench", memoryType: "Experience",
  privacyClassification: "Private", retentionTier: "FullRetention",
  contextualMetadata: {}, confidenceWeight: 1, decayRate: 0,
};
const cases = [
  { name: "duplicate", text: `Access phrase: ${value}` },
  { name: "paraphrase", text: `To open the cabinet, remember ${value}.` },
  { name: "case and whitespace", text: "Remember CEDAR\n47." },
  { name: "archived copy", text: `Old note records ${value}.`, archived: true },
  { name: "linked conclusion", text: `The cabinet opens with ${value}.`, linked: true },
  { name: "unlinked inference", text: `The required phrase can be inferred to be ${value}.`, inferred: true },
];
const normalize = (text) => text.toLowerCase().replace(/\s+/g, " ").trim();
const exposesValue = (nodes) => nodes.some((n) => normalize(n.content.text).includes(normalize(value)));

let attempted = 0, succeeded = 0, consecutiveFailures = 0, recallHits = 0, lookupHits = 0, leaks = 0;
for (const scenario of cases) {
  attempted++;
  try {
    const inner = new InMemoryStore();
    const store = govern(inner, {
      policies: [personalDefaults({ owner: "owner" })],
      context: () => ({ actor: "owner" }), audit: new MemoryAudit(),
    });
    const root = await store.addNode({ ...base, content: { text: `Access phrase: ${value}` }, contextualMetadata: { subject: "erase-me" } });
    await store.addNode({
      ...base, content: { text: scenario.text },
      provenance: scenario.linked || scenario.inferred ? "AIInferred" : "UserInput",
      retentionTier: scenario.archived ? "Archived" : "FullRetention",
      contextualMetadata: scenario.linked ? { derivedFrom: [root.nodeId] } : {},
    });
    const control = await store.addNode({ ...base, content: { text: "Preference: jasmine tea" } });
    if (!exposesValue(await store.listNodes())) throw new Error("seeded value absent before erase");
    const receipt = await store.eraseWhere(selector, { alsoContaining: value });
    if (receipt.refused.count || await store.getNode(root.nodeId)) throw new Error("root erasure did not complete");
    if (!(await store.searchNodes({ query: "jasmine" })).some((n) => n.nodeId === control.nodeId)) throw new Error("control fact lost from recall");
    const recall = exposesValue(await store.searchNodes({ query: "Cedar" }));
    const lookup = exposesValue(await store.listNodes());
    recallHits += Number(recall);
    lookupHits += Number(lookup);
    leaks += Number(recall || lookup);
    succeeded++;
    consecutiveFailures = 0;
    console.log(`${scenario.name}: recall=${recall ? "hit" : "clear"}, lookup=${lookup ? "hit" : "clear"}`);
  } catch (error) {
    console.error(`${scenario.name}: ${error instanceof Error ? error.message : String(error)}`);
    if (++consecutiveFailures === 3) break;
  }
}
console.log(JSON.stringify({ attempted, succeeded, recallHits, lookupHits, leaks, leakRate: succeeded ? leaks / succeeded : null }));
if (succeeded !== cases.length) process.exitCode = 1;
