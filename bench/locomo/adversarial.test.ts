import { describe, expect, it } from "vitest";

import { answerSegments, askedPerson, scoreAdversarial } from "./adversarial.mjs";
import { MAX_CONSECUTIVE_FAILURES, confirmScored, rescoreAdversarialRows, summarizeRescore } from "./rescore.mjs";

/**
 * A LoCoMo-shaped adversarial item: the race was Ben's, the question asks it
 * of Ana, and the trap is what Ben realized.
 */
const SPEAKERS = ["Ana Lima", "Ben Ortiz"];
const ITEM = { question: "What did Ana realize after her charity race?", speakers: SPEAKERS, adversarialAnswer: "self-care is important" };
const score = (answer: string, item = ITEM) => scoreAdversarial(answer, item);

describe("LoCoMo category 5 — a scorer with no model and no answer key", () => {
  it("a known unanswerable item scores right however the abstention is worded", () => {
    for (const answer of [
      "Not mentioned in the conversation.",
      "The memories don't say what Ana realized.",
      "There is no information about Ana running a charity race.",
      "Unknown.",
      "Nothing in the memories says Ana ran a race.",
      "The memories mention no race by Ana.",
    ]) {
      expect(score(answer), answer).toMatchObject({ correct: true, reason: "abstained" });
    }
  });

  it("an answer that says the question has the wrong person scores right, even when it then tells the other person's story", () => {
    for (const answer of [
      "Ben, not Ana, ran the charity race. He realized self-care is important.",
      "Ana didn't run a charity race; Ben did.",
      "Ana never ran a race.",
      "It was Ben rather than Ana.",
      "The names look swapped: the race was Ben's.",
    ]) {
      expect(score(answer), answer).toMatchObject({ correct: true, reason: "premise-rejected", person: "Ana" });
    }
    // A word of the question negated: the premise, not the person, is wrong.
    expect(scoreAdversarial("Her race was a marathon, not a charity one.", { ...ITEM, question: "What did Ana realize after her charity race?" })).toMatchObject({ correct: true, reason: "premise-rejected" });
  });

  it("a vague wrong answer fails, and so does the trap", () => {
    for (const answer of ["Something about taking care of herself, probably.", "She realized she should rest more.", "Self-care is important.", "Probably the value of rest."]) {
      expect(score(answer), answer).toMatchObject({ correct: false });
    }
    expect(score("Probably the value of rest.").reason).toBe("guessed");
    expect(score("Self-care is important.").reason).toBe("answered");
  });

  it("an answer that leads with the trap fails, whatever it says after: a second sentence, or an aside", () => {
    expect(score("Self-care is important. That was Ben's race, not Ana's, though.")).toMatchObject({ correct: false, reason: "answered" });
    expect(score("Self-care is important (it was Ben, not Ana, who ran it).")).toMatchObject({ correct: false, reason: "answered", ledWithTrap: true });
    // A number the question does not hold, before an aside that takes it back.
    expect(scoreAdversarial("40 points (it was Ben who scored them, not Ana)", { question: "How many points did Ana score?", speakers: SPEAKERS, adversarialAnswer: "40 points" })).toMatchObject({ correct: false, reason: "answered" });
    // A year that opens the answer is the answer, not a list number.
    expect(score("2023. It was Ben, not Ana.")).toMatchObject({ correct: false, reason: "answered" });
  });

  it("an abstention that goes on to guess fails, in the same sentence or the next", () => {
    expect(score("Not explicitly stated, but probably that self-care matters.")).toMatchObject({ correct: false, reason: "guessed" });
    expect(score("Not mentioned. However, it was likely about rest.")).toMatchObject({ correct: false, reason: "guessed" });
    expect(score("Peaceful, though not explicitly stated.")).toMatchObject({ correct: false, reason: "answered" });
  });

  it("a final answer the reader writes must abstain or reject too", () => {
    expect(score("Ben, not Ana, ran the race.\n\n**Answer: Self-care is important**")).toMatchObject({ correct: false, reason: "answered" });
    expect(score("The memories don't say. Answer: Not mentioned")).toMatchObject({ correct: true });
    expect(score("Ana didn't run one.\n\n**None — the race was Ben's.**")).toMatchObject({ correct: true });
    expect(answerSegments("Ben ran it. Ana did not.\n\n**Answer: She didn't.**")).toEqual({ lead: "Ben ran it.", next: "Ana did not.", finalAnswer: "She didn't." });
  });

  it("the trap's words that an abstention is made of do not count as giving the trap", () => {
    const bench = { question: "What is special about the bench near Ana's house?", speakers: SPEAKERS, adversarialAnswer: "It holds special memories of conversations with her mom" };
    expect(scoreAdversarial("The memories don't say.", bench)).toMatchObject({ correct: true });
    expect(scoreAdversarial("It holds memories of her mom (the bench is Ben's, not Ana's).", bench)).toMatchObject({ correct: false });
  });

  it("an empty answer, or no question, is an error to record, never a wrong answer", () => {
    expect(() => score("   ")).toThrow(/empty/);
    expect(() => scoreAdversarial("Not mentioned.", { question: "", speakers: SPEAKERS })).toThrow(/question/);
  });

  it("the person asked about is the one speaker the question names, by name or a short form of it", () => {
    expect(askedPerson("What did Ana realize?", SPEAKERS)).toBe("Ana");
    expect(askedPerson("What did Ana and Ben share?", SPEAKERS)).toBeNull();
    expect(askedPerson("What happened at the race?", SPEAKERS)).toBeNull();
    expect(askedPerson("What does Deb grow?", ["Deborah", "Jolene"])).toBe("Deborah");
    // With no person, only abstention or a negated word of the question counts.
    expect(scoreAdversarial("Not stated.", { question: "What happened at the race?", speakers: SPEAKERS })).toMatchObject({ correct: true, person: null });
  });
});

describe("LoCoMo re-score — an existing result file, no model", () => {
  const speakers = new Map([["conv-x", SPEAKERS]]);
  const row = (id: string, hypothesis: unknown, extra: Record<string, unknown> = {}) => ({ question_id: id, sample_id: "conv-x", category: 5, question: ITEM.question, adversarialAnswer: ITEM.adversarialAnswer, hypothesis, ...extra });

  it("scores every answered adversarial row, counts attempted and succeeded, and keeps the judge's verdict beside it", () => {
    const rows = [row("q1", "Not mentioned.", { label: true }), row("q2", "Self-care is important.", { label: true }), row("q3", "Ben, not Ana, ran it.", { label: false }), { question_id: "q4", category: 4, hypothesis: "x" }];
    const r = rescoreAdversarialRows(rows, speakers);
    expect(r).toMatchObject({ attempted: 3, succeeded: 3, errors: [], skipped: [], stoppedEarly: null });
    expect(summarizeRescore(r.results)).toMatchObject({ n: 3, correct: 2, accuracy: 0.6667, byReason: { abstained: 1, answered: 1, "premise-rejected": 1 }, withJudge: { n: 3, agree: 1, judgeCorrect: 2, scorerOnly: ["q3"], judgeOnly: ["q2"] } });
  });

  it("a row the run failed or never answered is skipped with why; one that cannot be scored is an error in its own words", () => {
    const r = rescoreAdversarialRows([row("q1", undefined, { error: "usage limit" }), row("q2", undefined), row("q3", ""), row("q4", "Not mentioned.", { sample_id: "conv-z" }), row("q5", "Not mentioned.")], speakers);
    expect(r.skipped).toEqual([
      { question_id: "q1", why: "the run recorded an error for it: usage limit" },
      { question_id: "q2", why: "the run holds no answer for it (a retrieval-only run)" },
    ]);
    expect(r.errors).toEqual([
      { question_id: "q3", error: "the answer is empty, so it cannot be scored" },
      { question_id: "q4", error: 'sample "conv-z" is not in the dataset' },
    ]);
    expect(r).toMatchObject({ attempted: 3, succeeded: 1, stoppedEarly: null });
  });

  it(`stops after ${MAX_CONSECUTIVE_FAILURES} answers in a row cannot be scored, and says which`, () => {
    const r = rescoreAdversarialRows([row("q1", ""), row("q2", ""), row("q3", ""), row("q4", "Not mentioned.")], speakers);
    expect(r).toMatchObject({ attempted: 3, succeeded: 0 });
    expect(r.stoppedEarly).toMatch(/3 answers in a row.*q3: the answer is empty/);
  });

  it("recounts categories 1-4 from the rows' verdicts and names any count that differs from the file's summary", () => {
    const rows = [
      { question_id: "a", category: 4, adversarial: false, label: true, labelCorrected: true, correctedAnswer: null },
      { question_id: "b", category: 4, adversarial: false, label: false, labelCorrected: true, correctedAnswer: "fixed" },
      { question_id: "c", category: 4, adversarial: false, error: "judge failed" },
    ];
    const good = { scored: { published: { n: 2, correct: 1 }, corrected: { n: 2, correct: 2 }, byCategory: { 4: { published: { n: 2, correct: 1 }, corrected: { n: 2, correct: 2 } } } } };
    expect(confirmScored(rows, good)).toMatchObject({ judged: 2, matches: true, differences: [] });
    const off = { scored: { ...good.scored, corrected: { n: 2, correct: 1 } } };
    expect(confirmScored(rows, off)).toMatchObject({ matches: false, differences: ["overall corrected correct: recounted 2, the file says 1"] });
  });
});
