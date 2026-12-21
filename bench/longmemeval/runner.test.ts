import { describe, expect, it } from "vitest";

import * as lib from "../../src/index.js";
import { UsageLimitError } from "./answerers.mjs";
import { evaluateInstance, runInstances, summarize } from "./harness.mjs";
import { cachingEmbedder, fastPathOptions, ingestHistory, recallRounds, rerankGate } from "./memory.mjs";
import { instance } from "./fixture.js";

/** A word-presence embedder: deterministic, and enough to give the vector side something to rank. */
const WORDS = ["city", "move", "moved", "tokyo", "berlin", "work", "baking", "sourdough", "japanese"];
function wordEmbedder() {
  return new lib.FakeEmbedder("words", WORDS.length, (text) => WORDS.map((w) => (text.toLowerCase().includes(w) ? 1 : 0)));
}

describe("LongMemEval ingestion — the public API, one memory per message", () => {
  it("files each message with its provenance, type, session date and session tag", async () => {
    const memory = await ingestHistory(lib, instance());
    try {
      const nodes = await memory.store.listNodes();
      expect(nodes).toHaveLength(9);
      const tokyo = nodes.find((n) => n.content.text === "I just moved to Tokyo for work.")!;
      expect(tokyo.provenance).toBe("UserInput");
      expect(tokyo.memoryType).toBe("Conversation");
      expect(tokyo.validFrom).toBe("2023-02-10T18:30:00.000Z");
      expect(tokyo.contextualMetadata).toMatchObject({ tags: ["answer_x1_1"], session: "answer_x1_1", turn: 0, role: "user" });
      expect(nodes.find((n) => n.content.text.startsWith("Congratulations"))!.provenance).toBe("AIInferred");
      // has_answer is the benchmark's label; it never reaches the memory.
      expect(JSON.stringify(nodes)).not.toContain("has_answer");
    } finally {
      memory.store.close();
    }
  });

  it("skips empty messages rather than storing blank memories", async () => {
    const x = instance();
    (x.haystack_sessions[0] as { content: string }[])[2]!.content = "   ";
    const memory = await ingestHistory(lib, x);
    expect(memory.memories).toBe(8);
    memory.store.close();
  });
});

describe("LongMemEval recall — memories back to the rounds the official reader sees", () => {
  it("names a round by its user turn, and an assistant hit brings its whole round", async () => {
    const x = instance({ question: "cycling" });
    const memory = await ingestHistory(lib, x);
    try {
      const { rounds } = await recallRounds(memory, x);
      expect(rounds).toEqual([
        {
          id: "answer_x1_2_1",
          date: "2023/05/20 (Sat) 02:21",
          turns: [
            { role: "user", content: "Update: I relocated to Berlin last week." },
            { role: "assistant", content: "Berlin is a great city for cycling." },
          ],
        },
      ]);
    } finally {
      memory.store.close();
    }
  });

  it("an assistant turn that opens a session belongs to the first user turn after it", async () => {
    const x = instance({ question: "baking" });
    const memory = await ingestHistory(lib, x);
    try {
      const { rounds } = await recallRounds(memory, x);
      expect(rounds.map((r) => r.id)).toEqual(["filler_a1_2"]);
    } finally {
      memory.store.close();
    }
  });

  it("a user turn and its reply both matching is one round, not two, and every id is in the official corpus", async () => {
    const x = instance();
    const memory = await ingestHistory(lib, x);
    try {
      const { rounds, memoriesRecalled } = await recallRounds(memory, x);
      const ids = rounds.map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(memoriesRecalled).toBeGreaterThan(rounds.length);
      expect(ids).toContain("answer_x1_1_1");
      for (const id of ids) expect(["filler_a1_2", "answer_x1_1_1", "noans_x1_1_3", "answer_x1_2_1"]).toContain(id);
    } finally {
      memory.store.close();
    }
  });

  it("with an embedder, every memory is embedded before the question and recall fuses both lists", async () => {
    const x = instance({ question: "Which city?" });
    const memory = await ingestHistory(lib, x, { embedder: wordEmbedder() });
    try {
      expect(await memory.store.listEmbeddings("words")).toHaveLength(memory.memories);
      const { rounds } = await recallRounds(memory, x);
      expect(rounds.map((r) => r.id)).toContain("answer_x1_2_1");
    } finally {
      memory.store.close();
    }
  });

  it("the caching embedder embeds each distinct text once across stores, and returns the same vectors", async () => {
    const seen: string[] = [];
    const inner = new lib.FakeEmbedder("words", 2, (t) => {
      seen.push(t);
      return [t.length, 0.1];
    });
    const cached = cachingEmbedder(inner);
    for (let i = 0; i < 2; i += 1) {
      const memory = await ingestHistory(lib, instance(), { embedder: cached });
      memory.store.close();
    }
    expect(seen).toHaveLength(9);
    expect(cached.stats).toEqual({ embedded: 9, reused: 9 });
    // 0.1 is not a float32 value, so the cache keeps the exact double.
    expect(await cached.embed(["Try a daily flashcard habit."])).toEqual([[28, 0.1]]);
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const reader = (text: string, prompts: string[] = []) => ({
  kind: "fake",
  describe: () => ({ kind: "fake" }),
  complete: async (prompt: string) => {
    prompts.push(prompt);
    return { text, modelIds: ["fake-reader"], usage: { input_tokens: prompt.length, output_tokens: 3 }, notionalCostUsd: 0.01 };
  },
});

describe("LongMemEval harness — one question end to end, and a run", () => {
  it("retrieval metrics, the reader prompt, the answer and the official verdict in one row", async () => {
    const readerPrompts: string[] = [];
    const judgePrompts: string[] = [];
    const row = await evaluateInstance(lib, instance(), { topK: 2, answerer: reader("You moved to Berlin.", readerPrompts), judge: reader("yes", judgePrompts) });
    expect(row.retrieval.skipped).toBeNull();
    expect(row.retrieval.metrics.session["recall_any@50"]).toBe(1);
    expect(row.shownRounds.length).toBeLessThanOrEqual(2);
    expect(readerPrompts[0]).toContain("Current Date: 2023/06/01 (Thu) 10:00\nQuestion: What city did I move to for work?");
    expect(judgePrompts[0]).toContain("Correct Answer: Berlin\n\nModel Response: You moved to Berlin.");
    expect(judgePrompts[0]).toContain("the updated answer is the required answer");
    expect(row).toMatchObject({ hypothesis: "You moved to Berlin.", label: true, answerModels: ["fake-reader"], judgeModels: ["fake-reader"] });
  });

  it("an abstention question skips the retrieval average and is judged on abstaining", async () => {
    const judgePrompts: string[] = [];
    const row = await evaluateInstance(lib, instance({ question_id: "q-city_abs" }), { answerer: reader("I don't know."), judge: reader("No", judgePrompts) });
    expect(row.retrieval).toEqual({ skipped: "abstention" });
    expect(judgePrompts[0]).toContain("unanswerable");
    expect(row.label).toBe(false);
  });

  it("without an answerer the row has retrieval metrics only — no model is called", async () => {
    const row = await evaluateInstance(lib, instance());
    expect(row.retrieval.metrics).toBeDefined();
    expect(row).not.toHaveProperty("hypothesis");
  });

  it("a question that keeps failing becomes an error row and the run goes on", async () => {
    const flaky = {
      ...reader("x"),
      complete: async (prompt: string) => {
        if (prompt.includes("Question: broken")) throw new Error("reader crashed");
        return { text: "Berlin", modelIds: ["fake-reader"], usage: null, notionalCostUsd: null };
      },
    };
    const seen: string[] = [];
    const rows = await runInstances(lib, [instance({ question_id: "a" }), instance({ question_id: "b", question: "broken" }), instance({ question_id: "c" })], { answerer: flaky }, { concurrency: 2, onRow: (r: { question_id: string }) => void seen.push(r.question_id) });
    expect(seen.sort()).toEqual(["a", "b", "c"]);
    expect(rows.find((r: { question_id: string }) => r.question_id === "b")).toMatchObject({ error: "reader crashed" });
    const s = summarize(rows);
    expect(s).toMatchObject({ questions: 3, errors: 1, answered: 2, models: { answer: { "fake-reader": 2 }, judge: {} } });
  });

  it("a usage limit stops the run: nothing new starts, and the error carries the rows that finished", async () => {
    let calls = 0;
    const limited = {
      ...reader("x"),
      complete: async () => {
        calls += 1;
        if (calls === 2) throw new UsageLimitError("Claude subscription limit: usage limit reached");
        return { text: "Berlin", modelIds: ["fake-reader"], usage: null, notionalCostUsd: null };
      },
    };
    const run = runInstances(lib, ["a", "b", "c", "d"].map((id) => instance({ question_id: id })), { answerer: limited }, { concurrency: 1 });
    await expect(run).rejects.toBeInstanceOf(UsageLimitError);
    await run.catch((e: { rows: unknown[] }) => expect(e.rows).toHaveLength(1));
    expect(calls).toBe(2);
  });

  it("stops after three consecutive failures, preserving each error and the attempted count", async () => {
    const seen: string[] = [];
    const failing = {
      ...reader("x"),
      complete: async (prompt: string) => {
        const id = /Question: (\w+)/.exec(prompt)?.[1];
        seen.push(id ?? "missing");
        if (id !== "ok") throw new Error(`reader failed for ${id}`);
        return { text: "Berlin", modelIds: ["fake-reader"], usage: null, notionalCostUsd: null };
      },
    };
    const questions = ["bad1", "ok", "bad2", "bad3", "bad4", "unstarted"].map((id) => instance({ question_id: id, question: id }));
    await expect(runInstances(lib, questions, { answerer: failing }, { concurrency: 1 })).rejects.toMatchObject({
      attempted: 5,
      succeeded: 1,
      rows: [
        { question_id: "bad1", error: "reader failed for bad1" },
        { question_id: "ok" },
        { question_id: "bad2", error: "reader failed for bad2" },
        { question_id: "bad3", error: "reader failed for bad3" },
        { question_id: "bad4", error: "reader failed for bad4" },
      ],
    });
    expect(seen).toEqual(["bad1", "ok", "bad2", "bad3", "bad4"]);
  });

  it("stops a run with no successes after its third failure", async () => {
    const failing = { ...reader("x"), complete: async () => { throw new Error("reader unavailable"); } };
    await expect(runInstances(lib, ["a", "b", "c", "d"].map((id) => instance({ question_id: id })), { answerer: failing }, { concurrency: 1 })).rejects.toMatchObject({
      attempted: 3,
      succeeded: 0,
      rows: [
        { question_id: "a", error: "reader unavailable" },
        { question_id: "b", error: "reader unavailable" },
        { question_id: "c", error: "reader unavailable" },
      ],
    });
  });

  it("stops when a result cannot be recorded and reports that question's error", async () => {
    await expect(runInstances(lib, [instance({ question_id: "a" }), instance({ question_id: "b" })], {}, {
      concurrency: 1,
      onRow: (row: { question_id: string }) => {
        if (row.question_id === "a") throw new Error("disk full");
      },
    })).rejects.toMatchObject({ message: "Could not record a: disk full", attempted: 1, succeeded: 0, rows: [] });
  });

  it("--recall-pool bounds how many memories recall returns", async () => {
    expect((await evaluateInstance(lib, instance())).memoriesRecalled).toBeGreaterThan(2);
    // Half from each list: keyword-only, that is one.
    expect((await evaluateInstance(lib, instance(), { recallPool: 2 })).memoriesRecalled).toBe(1);
    expect((await evaluateInstance(lib, instance(), { recallPool: 2, embedder: wordEmbedder() })).memoriesRecalled).toBeLessThanOrEqual(2);
  });

  it("with a reranker, the reader sees rounds in the cross-encoder's order", async () => {
    const plain = await evaluateInstance(lib, instance({ question: "city" }));
    expect(plain.shownRounds[0]).toBe("answer_x1_2_1"); // "Berlin is a great city"
    const tokyoFirst = new lib.FakeReranker("fake", (_q: string, p: string) => (p.includes("Tokyo") ? 1 : 0));
    const row = await evaluateInstance(lib, instance({ question: "city" }), { embedder: wordEmbedder(), reranker: tokyoFirst });
    expect(row.shownRounds[0]).toBe("answer_x1_1_1");
  });

  it("with expand, recall resolves the question's period against the question's own date", async () => {
    // Two sessions about the trip. By words alone January's says more and comes
    // first; "in May", read against 1 June, moves May's above it.
    const x = instance({
      question: "Where did I go for the bakery trip in May?",
      question_date: "2023/06/01 (Thu) 10:00",
      haystack_session_ids: ["answer_may", "answer_jan"],
      haystack_dates: ["2023/05/10 (Wed) 09:00", "2023/01/10 (Tue) 09:00"],
      haystack_sessions: [
        [{ role: "user", content: "I went on a bakery trip.", has_answer: true }],
        [{ role: "user", content: "I went on a bakery trip, a bakery trip.", has_answer: true }],
      ],
      answer_session_ids: ["answer_may", "answer_jan"],
    });
    expect((await evaluateInstance(lib, x)).shownRounds).toEqual(["answer_jan_1", "answer_may_1"]);
    const row = await evaluateInstance(lib, x, { expand: true });
    expect(row.shownRounds).toEqual(["answer_may_1", "answer_jan_1"]);
    expect(row.cues).toEqual({ aggregation: false, order: null, windows: ["in May"], parts: 0 });
  });

  it("a question that counts across sessions gets the aggregate top-k and the chain-of-note reader; the others do not", async () => {
    const prompts: string[] = [];
    const options = { topK: 1, aggregateTopK: 3, chainOfNote: true, answerer: reader("2", prompts) };
    const counting = await evaluateInstance(lib, instance({ question: "How many cities did I move to for work?" }), options);
    expect(counting.cues.aggregation).toBe(true);
    expect(counting.shownRounds.length).toBeGreaterThan(1);
    expect(counting.reading).toBe("chain-of-note");
    expect(prompts[0]).toContain("Step 1, notes.");
    const single = await evaluateInstance(lib, instance(), options);
    expect(single.cues.aggregation).toBe(false);
    expect(single.shownRounds).toHaveLength(1);
    expect(single.reading).toBe("con");
    expect(prompts[1]).toMatch(/Answer \(step by step\):$/);
    // The row records how much of the evidence the reader saw.
    expect(counting.retrieval.shown).toMatchObject({ rounds: counting.shownRounds.length, evidence: 2 });
  });

  it("times the recall call alone: a slow reranker shows in it, a slow reader does not", async () => {
    const slowReranker = { model: "slow", score: async (_q: string, ps: string[]) => (await sleep(60), ps.map(() => 0)) };
    const slowReader = { ...reader("Berlin"), complete: async (p: string) => (await sleep(300), reader("Berlin").complete(p)) };
    const row = await evaluateInstance(lib, instance(), { reranker: slowReranker, answerer: slowReader });
    expect(row.recall.ms).toBeGreaterThanOrEqual(55);
    expect(row.recall.cpuMs).toBeGreaterThanOrEqual(0);
    expect(typeof row.recall.load1).toBe("number");
    expect(row.ms - row.recall.ms).toBeGreaterThanOrEqual(290);
    expect(summarize([row]).recall).toMatchObject({ n: 1, ms: { p50: row.recall.ms, p95: row.recall.ms } });
  });

  it("a run builds memories and recalls one question at a time, while readers still overlap", async () => {
    const inside = { now: 0, most: 0 };
    const reading = { now: 0, most: 0 };
    const enter = (c: { now: number; most: number }) => ((c.now += 1), (c.most = Math.max(c.most, c.now)));
    const countingReranker = { model: "counting", score: async (_q: string, ps: string[]) => (enter(inside), await sleep(20), (inside.now -= 1), ps.map(() => 0)) };
    // A reader waits for a second one to arrive, not for a fixed time the next question's build and recall
    // must beat: on a loaded machine they do not. If readers never overlap, giving up fails the last check.
    let overlapped = () => {};
    const overlap = new Promise<void>((resolve) => (overlapped = resolve));
    const giveUp = setTimeout(overlapped, 10_000);
    const countingReader = { ...reader("x"), complete: async (p: string) => (enter(reading) > 1 && overlapped(), await overlap, (reading.now -= 1), reader("x").complete(p)) };
    const rows = await runInstances(lib, ["a", "b", "c", "d"].map((id) => instance({ question_id: id })), { reranker: countingReranker, answerer: countingReader }, { concurrency: 4 }).finally(() => clearTimeout(giveUp));
    expect(rows).toHaveLength(4);
    expect(inside.most).toBe(1);
    expect(reading.most).toBeGreaterThan(1);
  }, 20_000);

  it("--content-words reaches recall as its option", async () => {
    expect(fastPathOptions({ contentWords: true })).toEqual({ options: { contentWords: true }, text: ", contentWords: true" });
    expect(fastPathOptions()).toEqual({ options: {}, text: "" });
    // Keyword-only, so the keyword search is all there is: "I", "to" and "for" match
    // messages that "move" and "work" do not, and those drop out.
    const x = instance({ question: "Where did I move to for work?" });
    const plain = await evaluateInstance(lib, x);
    const content = await evaluateInstance(lib, x, { recallOptions: { contentWords: true } });
    expect(content.memoriesRecalled).toBeGreaterThan(0);
    expect(content.memoriesRecalled).toBeLessThan(plain.memoriesRecalled);
  });

  it("--rerank-depth: the reranker reads only the best candidates", async () => {
    const read: number[] = [];
    const recording = { model: "rec", score: async (_q: string, ps: string[]) => (read.push(ps.length), ps.map(() => 0)) };
    const all = await evaluateInstance(lib, instance(), { reranker: recording });
    expect(read[0]).toBe(all.memoriesRecalled);
    await evaluateInstance(lib, instance(), { reranker: recording, rerankDepth: 1 });
    expect(read[1]).toBe(1);
  });

  it("--rerank-when window: the reranker reads only questions that name a period", async () => {
    const period = instance({ question: "What city did I move to last week?" });
    const plain = instance();
    expect(rerankGate(lib, period, "window")).toEqual({ rerank: true });
    expect(rerankGate(lib, plain, "window")).toEqual({ rerank: false });
    expect(rerankGate(lib, plain, "always")).toEqual({});
    expect(rerankGate(lib, plain)).toEqual({});
    expect(() => rerankGate(lib, plain, "sometimes")).toThrow(/always or window/);

    const queries: string[] = [];
    const tokyoFirst = { model: "rec", score: async (q: string, ps: string[]) => (queries.push(q), ps.map((p) => (p.includes("Tokyo") ? 1 : 0))) };
    // A question that names no period recalls exactly as it would with no reranker, which is never called:
    // the same memory, recalled by a retriever with and one without it, in the same order.
    const embedder = wordEmbedder();
    const memory = await ingestHistory(lib, plain, { embedder });
    try {
      const without = await recallRounds(memory, plain);
      const withReranker = { ...memory, retriever: new lib.HybridRetriever(memory.store, embedder, { reranker: tokyoFirst }) };
      expect((await recallRounds(withReranker, plain, { recallOptions: rerankGate(lib, plain, "window") })).rounds).toEqual(without.rounds);
      expect(queries).toEqual([]);
      expect((await recallRounds(withReranker, plain)).rounds[0]!.id).toBe("answer_x1_1_1");
      expect(queries).toEqual([plain.question]);
    } finally {
      memory.store.close();
    }
    queries.length = 0;
    // Through the harness: each row says whether it was reranked. Each run builds its own
    // store, where fused ties may fall another way, so rounds compare as the set the reader sees.
    const sorted = (xs: string[]) => [...xs].sort();
    const gatedPlain = await evaluateInstance(lib, plain, { embedder: wordEmbedder(), reranker: tokyoFirst, rerankWhen: "window" });
    expect(queries).toEqual([]);
    expect(gatedPlain.reranked).toBe(false);
    expect(await evaluateInstance(lib, plain, { embedder: wordEmbedder() })).not.toHaveProperty("reranked");
    // One that does is reranked, as it is with the reranker always on.
    const always = await evaluateInstance(lib, period, { embedder: wordEmbedder(), reranker: tokyoFirst });
    const gatedPeriod = await evaluateInstance(lib, period, { embedder: wordEmbedder(), reranker: tokyoFirst, rerankWhen: "window" });
    expect(queries).toEqual([period.question, period.question]);
    expect(gatedPeriod.reranked).toBe(true);
    expect(always.reranked).toBe(true);
    expect(sorted(gatedPeriod.shownRounds)).toEqual(sorted(always.shownRounds));
    expect(gatedPeriod.shownRounds[0]).toBe("answer_x1_1_1");
  });

  it("sums the CLI's usage and notional cost, and counts every model id that answered", () => {
    const s = summarize([
      { question_id: "a", question_type: "multi-session", retrieval: { skipped: "abstention" }, answerModels: ["m1"], judgeModels: ["j1"], answerUsage: { input_tokens: 10 }, judgeUsage: { input_tokens: 2 }, answerNotionalCostUsd: 0.5, judgeNotionalCostUsd: 0.25, label: true, hypothesis: "h", promptChars: 100, ms: 2000 },
      { question_id: "b", question_type: "multi-session", retrieval: { skipped: "abstention" }, answerModels: ["m1", "m2"], answerUsage: { input_tokens: 5, service_tier: "standard" }, answerNotionalCostUsd: 0.5, label: false, hypothesis: "h", promptChars: 300, ms: 4000 },
    ]);
    expect(s.models).toEqual({ answer: { m1: 2, m2: 1 }, judge: { j1: 1 } });
    expect(s.usage).toEqual({ answer: { input_tokens: 15 }, judge: { input_tokens: 2 } });
    expect(s.notionalCostUsd).toBe(1.25);
    expect(s.meanPromptChars).toBe(200);
    expect(s.meanSecondsPerQuestion).toBe(3);
    expect(s.qa.overallAccuracy).toBe(0.5);
  });
});
