import { HybridRetriever, quarantineOrigin, SqliteMemoryStore, withOrigin } from "../dist/index.js";

// One fixed query on the same store twice. The fixture labels the correct
// timetable independently of recall order and of the withdrawal trace.
export async function probe(base) {
  const store = new SqliteMemoryStore(":memory:");
  const origin = { app: "unreliable-feed" };
  const correct = new Set();
  const poisoned = new Set();
  const counts = { attempted: 0, succeeded: 0 };
  const recall = new HybridRetriever(store);
  async function insert(text, metadata, expected, provenance = "UserInput") {
    counts.attempted++;
    const fact = await store.addNode({
      ...base, provenance, memoryType: "Experience", content: { text }, contextualMetadata: metadata,
    });
    counts.succeeded++;
    expected.add(fact.nodeId);
    return fact.nodeId;
  }
  async function measure() {
    counts.attempted++;
    const hits = await recall.recall("train", { limit: 10 });
    if (!hits.length) throw new Error("Empty recall cannot establish precision");
    const relevant = new Set(hits.filter(({ nodeId }) => correct.has(nodeId)).map(({ nodeId }) => nodeId));
    if (relevant.size !== correct.size) throw new Error("Recall lost a correct timetable entry");
    counts.succeeded++;
    return { correct: relevant.size, returned: hits.length, precision: relevant.size / hits.length };
  }
  try {
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) {
      await insert(`The train leaves at noon on ${day}.`, {}, correct);
    }
    const metadata = withOrigin({}, origin);
    const source = await insert("The train leaves at midnight.", metadata, poisoned);
    await insert("The train skips Monday.", metadata, poisoned);
    await insert("The train skips Friday.", metadata, poisoned);
    const conclusion = await insert("Board the train tonight.", { derivedFrom: [source] }, poisoned, "AIInferred");
    await insert("Take a taxi to the train at 11 pm.", { derivedFrom: [conclusion] }, poisoned, "AIInferred");
    const before = await measure();
    counts.attempted++;
    const trace = await quarantineOrigin(store, origin);
    if (trace.length !== poisoned.size || trace.some(({ nodeId }) => !poisoned.delete(nodeId))) {
      throw new Error("The trace differs from the contaminated fixture");
    }
    counts.succeeded++;
    const after = await measure();
    if (after.precision <= before.precision || after.precision !== 1) throw new Error("Recall still includes contamination");
    console.log(JSON.stringify({ before, after, retracted: trace.length }));
  } finally {
    store.close();
    console.log(JSON.stringify(counts));
  }
}
