/**
 * LoCoMo end to end: a conversation's memory built once, every question of it
 * recalled against it, then each question read, answered and judged — against
 * the published key and, where the audit corrects it, against the corrected
 * key too.
 */
import { loadavg } from "node:os";

import { BenchmarkStopError } from "../longmemeval/answerers.mjs";
import { judgeLabel as longMemEvalLabel } from "../longmemeval/prompts.mjs";
import { scoreAdversarial } from "./adversarial.mjs";
import { adjacentTurns, conversationTurns, ingestConversation, recallTurns, showTurns } from "./memory.mjs";
import { readerInputTokens, retrievalFor } from "./metrics.mjs";
import { adversarialJudgePrompt, answerPrompt, judgeLabel, judgePrompt, keywordRule } from "./prompts.mjs";
import { supportCheck, supportNote } from "./support.mjs";

/**
 * What the reader is shown, one arm per run:
 *   - `recall`: what the library's recall returns for the question (the
 *     benchmark itself);
 *   - `full-context`: every turn of the conversation, no memory built: the
 *     ceiling, so a result shows what recall costs against reading it all;
 *   - `no-memory`: no turn at all, the negative control: what the reader and
 *     judge score from the question alone (guessing, and a lenient judge).
 *     On category 5 every right answer is then an abstention, so it also
 *     checks the adversarial scorer: a scorer that marks many of those wrong
 *     is missing a way of saying "not mentioned".
 */
export const ARMS = ["recall", "full-context", "no-memory"];

/**
 * The two arms that build no memory: each question carries the turns it is
 * shown (all of them, or none) and no recall.
 */
export function armConversation(conversation, questions, arm) {
  if (arm !== "full-context" && arm !== "no-memory") throw new Error(`armConversation is for the full-context and no-memory arms, not ${JSON.stringify(arm)}`);
  const turns = arm === "full-context" ? conversationTurns(conversation) : [];
  return { memories: null, recalled: questions.map((question) => ({ question, turns, memoriesRecalled: null, recall: null })) };
}

/**
 * Build `conversation`'s memory and recall each of `questions` against it, one
 * at a time (so a recall is never timed while another runs). A question whose
 * recall throws gets `{ error }` and the rest go on; a memory that cannot be
 * built throws. With `neighbours`, each recalled item also carries
 * `adjacent`: the turns beside each recalled turn in its session, for
 * `showTurns` (looked up after the timed recall, from the conversation's
 * order; no store read).
 */
export async function recallConversation(lib, conversation, questions, { embedder, expand = false, recallPool, store, stripSpeakers = false, contentWords = false, neighbours = 0 } = {}) {
  const memory = await ingestConversation(lib, conversation, { embedder, ...(store ? { store } : {}) });
  try {
    const recalled = [];
    for (const question of questions) {
      try {
        const r = await recallTurns(memory, conversation, question, { expand, stripSpeakers, contentWords, ...(recallPool ? { recallPool } : {}) });
        const adjacent = neighbours ? new Map(r.turns.slice(0, neighbours).map((t) => [t.diaId, adjacentTurns(memory, t)])) : undefined;
        recalled.push({ question, ...r, ...(adjacent ? { adjacent } : {}), recall: { ...r.recall, load1: Math.round(loadavg()[0] * 100) / 100 } });
      } catch (e) {
        recalled.push({ question, error: `recall failed: ${e?.message ?? e}` });
      }
    }
    return { memories: memory.memories, recalled };
  } finally {
    // SQLite stores hold a handle; the in-memory one the tests use has nothing to close.
    memory.store.close?.();
  }
}

/** The fields every row carries, error or not. */
function baseRow(question, auditKey) {
  const fix = auditKey?.get(question.question_id) ?? null;
  return {
    question_id: question.question_id,
    sample_id: question.sample_id,
    category: question.category,
    adversarial: question.adversarial,
    question: question.question,
    answer: question.answer,
    correctedAnswer: fix ? fix.correctAnswer : null,
    auditErrorType: fix ? fix.errorType : null,
    ...(question.adversarial ? { adversarialAnswer: question.adversarialAnswer } : {}),
    evidence: question.evidence,
    ...(question.evidenceUnresolved.length ? { evidenceUnresolved: question.evidenceUnresolved } : {}),
  };
}

/**
 * One question's row, from its recall: retrieval numbers, then (with an
 * answerer) the reader's answer, then (with judges) the verdicts. A scored
 * question is judged by the pinned LoCoMo judge against the published
 * answer, and again against the audit's when the audit changes it
 * (`labelCorrected`; otherwise the same verdict). An adversarial one is scored
 * by `scoreAdversarial` (no model: `adversarialCorrect`, `adversarialReason`),
 * then judged by `abstentionJudge` on whether it says the conversation does
 * not hold the answer, and by LoCoMo's keyword rule. An empty answer to an
 * adversarial question is that question's error, not a wrong answer.
 *
 * `neighbours` fills what is shown with the turns beside the first N recalled
 * (`showTurns`); `support` runs the support check on what is shown, records
 * it on the row (with no answerer too), and, when it fires, ends the reader's
 * context with its note. Both read recall's turns, so they are refused in the
 * full-context and no-memory arms, which show `recalled.turns` as they are
 * and report no retrieval.
 */
export async function evaluateQuestion(conversation, recalled, { memories, arm = "recall", topK = 40, neighbours = 0, support = false, reading = "c25", answerer = null, judge = null, abstentionJudge = null, auditKey = null } = {}) {
  const started = Date.now();
  const { question, turns } = recalled;
  if (!ARMS.includes(arm)) throw new Error(`Unknown arm ${JSON.stringify(arm)} (use ${ARMS.join(", ")})`);
  if (arm !== "recall" && (neighbours || support)) throw new Error(`The ${arm} arm shows no recall, so neighbours and the support check (which read recall's turns) do not apply`);
  if (neighbours && !recalled.adjacent) throw new Error("neighbours needs the recalled turns' neighbours: recall with the same neighbours option");
  const shown = arm === "recall" ? showTurns(turns, { topK, neighbours, adjacent: recalled.adjacent }) : turns;
  const check = support ? supportCheck(question.question, conversation.speakers, shown) : null;
  const row = {
    ...baseRow(question, auditKey),
    arm,
    memories,
    memoriesRecalled: recalled.memoriesRecalled,
    ...(recalled.query !== undefined && recalled.query !== question.question ? { recallQuery: recalled.query } : {}),
    recall: recalled.recall,
    retrieval: arm === "recall" ? retrievalFor(turns.map((t) => t.diaId), shown.map((t) => t.diaId), question.evidence) : { skipped: arm },
    // The full-context arm shows every turn: the count says it, without ~600 ids on every row.
    ...(arm === "full-context" ? {} : { shownTurns: shown.map((t) => t.diaId) }),
    shownTurnCount: shown.length,
    ...(check ? { supportCheck: check } : {}),
    reading,
  };
  if (answerer) {
    const prompt = answerPrompt(conversation, question, shown, reading, { note: check?.fired ? supportNote(check) : null });
    const answer = await answerer.complete(prompt);
    Object.assign(row, {
      promptChars: prompt.length,
      hypothesis: answer.text,
      readerInputTokens: readerInputTokens(answer.usage),
      answerModels: answer.modelIds,
      answerUsage: answer.usage,
      answerNotionalCostUsd: answer.notionalCostUsd,
    });
    if (question.adversarial) {
      // First, so an answer it cannot score (an empty one) costs no verdict call.
      // The row keeps the answer it paid for, with the error beside it.
      let sound;
      try {
        sound = scoreAdversarial(answer.text, { question: question.question, speakers: conversation.speakers, adversarialAnswer: question.adversarialAnswer });
      } catch (e) {
        Object.assign(row, { error: String(e?.message ?? e), ms: Date.now() - started });
        return row;
      }
      Object.assign(row, { adversarialCorrect: sound.correct, adversarialReason: sound.reason, ...(sound.ledWithTrap ? { adversarialLedWithTrap: true } : {}) });
      row.keywordRule = keywordRule(answer.text);
      if (abstentionJudge) {
        const verdict = await abstentionJudge.complete(adversarialJudgePrompt(question, answer.text));
        Object.assign(row, { judgeResponse: verdict.text, label: longMemEvalLabel(verdict.text), judgeModels: verdict.modelIds, judgeUsage: verdict.usage, judgeNotionalCostUsd: verdict.notionalCostUsd });
      }
    } else if (judge) {
      const verdict = await judge.complete(judgePrompt(question.question, question.answer, answer.text));
      Object.assign(row, { judgeResponse: verdict.text, label: judgeLabel(verdict.text), judgeModels: verdict.modelIds, judgeUsage: verdict.usage, judgeNotionalCostUsd: verdict.notionalCostUsd });
      if (row.correctedAnswer !== null) {
        const fixed = await judge.complete(judgePrompt(question.question, row.correctedAnswer, answer.text));
        Object.assign(row, { judgeCorrectedResponse: fixed.text, labelCorrected: judgeLabel(fixed.text), judgeCorrectedModels: fixed.modelIds, judgeCorrectedUsage: fixed.usage, judgeCorrectedNotionalCostUsd: fixed.notionalCostUsd });
      } else row.labelCorrected = row.label;
    }
  }
  row.ms = Date.now() - started;
  return row;
}

/**
 * Every selected question of `conversations`, a conversation at a time:
 * build and recall, then answer and judge `concurrency` wide, calling `onRow`
 * as each question finishes (the CLI appends it to a progress file).
 * Questions in `done` are skipped. A question that fails becomes a row with
 * `error` (why, in its own words) and the run goes on; 3 failures in a row
 * stop it, and so does a usage limit (once the questions in flight finish).
 * A stopped run throws, carrying `attempted` and `succeeded`.
 */
export async function runLocomo(lib, conversations, options, { concurrency = 4, onRow = () => {}, done = new Set() } = {}) {
  const arm = options.arm ?? "recall";
  if (!ARMS.includes(arm)) throw new Error(`Unknown arm ${JSON.stringify(arm)} (use ${ARMS.join(", ")})`);
  const rows = [];
  let stop = null;
  let attempted = 0;
  let consecutiveFailures = 0;
  const record = async (row) => {
    attempted += 1;
    try {
      await onRow(row);
    } catch (e) {
      stop ??= new Error(`Could not record ${row.question_id}: ${e?.message ?? e}`);
      return;
    }
    rows.push(row);
    consecutiveFailures = row.error ? consecutiveFailures + 1 : 0;
    if (consecutiveFailures >= 3) stop ??= new Error(`Stopped after 3 consecutive question failures (the last: ${row.error})`);
  };
  for (const conversation of conversations) {
    if (stop) break;
    const todo = conversation.questions.filter((q) => !done.has(q.question_id));
    if (todo.length === 0) continue;
    let built;
    try {
      built = arm === "recall" ? await recallConversation(lib, conversation, todo, options) : armConversation(conversation, todo, arm);
    } catch (e) {
      const why = `${arm === "recall" ? "building the memory of" : `showing the ${arm} arm of`} ${conversation.sampleId} failed: ${e?.message ?? e}`;
      for (const q of todo) {
        if (stop) break;
        await record({ ...baseRow(q, options.auditKey), error: why });
      }
      continue;
    }
    let next = 0;
    const worker = async () => {
      while (stop === null && next < built.recalled.length) {
        const recalled = built.recalled[next++];
        let row;
        if (recalled.error) row = { ...baseRow(recalled.question, options.auditKey), error: recalled.error };
        else {
          try {
            row = await evaluateQuestion(conversation, recalled, { ...options, memories: built.memories });
          } catch (e) {
            if (e instanceof BenchmarkStopError) {
              stop ??= e;
              attempted += 1;
              return;
            }
            row = { ...baseRow(recalled.question, options.auditKey), error: String(e?.message ?? e) };
          }
        }
        await record(row);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, built.recalled.length)) }, worker));
  }
  if (stop) throw Object.assign(stop, { rows, attempted, succeeded: rows.filter((r) => !r.error).length });
  return rows;
}
