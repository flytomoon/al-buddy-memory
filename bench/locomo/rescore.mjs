#!/usr/bin/env node
// Usage: node bench/locomo/rescore.mjs <result.json> [--out file.json] [--data locomo10.json] [--allow-unpinned]
//
// Re-scores a LoCoMo result file that is already written, with no model call:
// category 5 by the no-model scorer (bench/locomo/adversarial.mjs), every
// answer the file holds; and categories 1-4 recounted from the rows' own
// verdicts and checked against the file's summary, so a published number is
// confirmed from its rows. The scorer reads each question's text, trap and
// speakers from the pinned dataset (node bench/locomo/download.mjs), not from
// the result file; it refuses a dataset whose SHA-256 is not the one the
// result file ran on, and a row whose question or trap differs is an error.
//
// Writes <the result's name>.rescore.json beside it (or --out), never over an
// existing file: the scorer's verdict and reason for every adversarial answer,
// and every question where it and the run's abstention judge disagree, with
// the lead it read, to be read by hand. The last line printed is "RESULT: ...".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { runInfo } from "../lib/run-info.mjs";
import { sha256File } from "../longmemeval/download.mjs";
import { ADVERSARIAL_SCORER_DESCRIPTION, ADVERSARIAL_SCORER_VERSION, scoreAdversarial } from "./adversarial.mjs";
import { ADVERSARIAL, SCORED_CATEGORIES, loadConversations } from "./dataset.mjs";
import { localPath, readLocomoManifest } from "./download.mjs";
import { summarizeAnswers } from "./metrics.mjs";

/** How many answers in a row may fail to score before the re-score stops. */
export const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Every adversarial question of the dataset by question_id: its sample, text,
 * trap and the conversation's two speakers. What the scorer reads comes from
 * here, not from the result file.
 */
export function adversarialIndex(conversations) {
  const byId = new Map();
  for (const c of conversations) for (const q of c.questions) if (q.adversarial) byId.set(q.question_id, { sample_id: q.sample_id, question: q.question, adversarialAnswer: q.adversarialAnswer, speakers: c.speakers });
  return byId;
}

/**
 * Score every answered adversarial row of a result file against
 * `datasetById` (`adversarialIndex`): the question and trap the scorer reads
 * are the dataset's, and a row whose sample, question or trap differs from it
 * is an error, not a verdict. Returns what was attempted and what succeeded; a
 * row the run itself failed or never answered is `skipped`, with why; a row
 * that cannot be scored is an `errors` entry, in its own words, and 3 of those
 * in a row stop it (`stoppedEarly`, with the rows never reached counted in
 * `notReached`).
 */
export function rescoreAdversarialRows(rows, datasetById) {
  const results = [];
  const errors = [];
  const skipped = [];
  let attempted = 0;
  let consecutive = 0;
  let stoppedEarly = null;
  const adversarial = rows.filter((r) => r?.category === ADVERSARIAL);
  let reached = 0;
  for (const row of adversarial) {
    reached += 1;
    if (row.error) {
      skipped.push({ question_id: row.question_id, why: `the run recorded an error for it: ${row.error}` });
      continue;
    }
    if (typeof row.hypothesis !== "string") {
      skipped.push({ question_id: row.question_id, why: "the run holds no answer for it (a retrieval-only run)" });
      continue;
    }
    attempted += 1;
    try {
      const item = datasetById.get(row.question_id);
      if (!item) throw new Error(`question ${JSON.stringify(row.question_id)} is not an adversarial question of the dataset`);
      if (row.sample_id !== item.sample_id) throw new Error(`the row says sample ${JSON.stringify(row.sample_id)}; the dataset puts ${row.question_id} in ${JSON.stringify(item.sample_id)}`);
      if (row.question !== undefined && row.question !== item.question) throw new Error(`the row's question is not the dataset's (${JSON.stringify(row.question)} against ${JSON.stringify(item.question)})`);
      if (row.adversarialAnswer !== undefined && row.adversarialAnswer !== item.adversarialAnswer) throw new Error(`the row's trap is not the dataset's (${JSON.stringify(row.adversarialAnswer)} against ${JSON.stringify(item.adversarialAnswer)})`);
      const v = scoreAdversarial(row.hypothesis, { question: item.question, speakers: item.speakers, adversarialAnswer: item.adversarialAnswer });
      results.push({
        question_id: row.question_id,
        correct: v.correct,
        reason: v.reason,
        ...(v.ledWithTrap ? { ledWithTrap: true } : {}),
        judge: typeof row.label === "boolean" ? row.label : null,
        keywordRule: typeof row.keywordRule === "boolean" ? row.keywordRule : null,
        lead: v.lead,
        finalAnswer: v.finalAnswer,
      });
      consecutive = 0;
    } catch (e) {
      errors.push({ question_id: row.question_id, error: String(e?.message ?? e) });
      consecutive += 1;
      if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
        stoppedEarly = `stopped after ${consecutive} answers in a row could not be scored (the last, ${row.question_id}: ${e?.message ?? e})`;
        break;
      }
    }
  }
  return { attempted, succeeded: results.length, errors, skipped, notReached: adversarial.length - reached, stoppedEarly, results };
}

/** The scorer's numbers over its results, and where it and the abstention judge part. */
export function summarizeRescore(results) {
  const byReason = {};
  for (const r of results) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
  const correct = results.filter((r) => r.correct).length;
  const both = results.filter((r) => typeof r.judge === "boolean");
  const ids = (xs) => xs.map((r) => r.question_id);
  return {
    n: results.length,
    correct,
    accuracy: results.length ? Math.round((correct / results.length) * 10_000) / 10_000 : null,
    byReason,
    withJudge: {
      n: both.length,
      agree: both.filter((r) => r.judge === r.correct).length,
      judgeCorrect: both.filter((r) => r.judge).length,
      scorerOnly: ids(both.filter((r) => r.correct && !r.judge)),
      judgeOnly: ids(both.filter((r) => !r.correct && r.judge)),
    },
  };
}

/**
 * Categories 1-4 recounted from the rows' verdicts (`label`,
 * `labelCorrected`), set beside the file's own summary: `matches` is false,
 * with each difference named, when any count disagrees.
 */
export function confirmScored(rows, fileSummary) {
  const recounted = summarizeAnswers(rows.filter((r) => !r.error)).scored;
  const differences = [];
  const compare = (where, a, b) => {
    for (const k of ["n", "correct"]) if ((a?.[k] ?? null) !== (b?.[k] ?? null)) differences.push(`${where} ${k}: recounted ${a?.[k] ?? "none"}, the file says ${b?.[k] ?? "none"}`);
  };
  const file = fileSummary?.scored;
  for (const key of ["published", "corrected"]) compare(`overall ${key}`, recounted[key], file?.[key]);
  for (const c of SCORED_CATEGORIES) for (const key of ["published", "corrected"]) compare(`category ${c} ${key}`, recounted.byCategory[c]?.[key], file?.byCategory?.[c]?.[key]);
  return { judged: recounted.published.n, matches: differences.length === 0, differences, recounted };
}

/** Write `value` to `path` only if no file is there yet, even one another run made a moment ago. */
function writeJsonNew(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

const pct = (x) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);

async function main() {
  const fail = (message, code = 1) => {
    console.error(message);
    console.log(`RESULT: the LoCoMo re-score did not finish: ${message.split("\n")[0]}`);
    process.exit(code);
  };
  let args;
  let positionals;
  try {
    ({ values: args, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, data: { type: "string" }, "allow-unpinned": { type: "boolean", default: false } } }));
  } catch (e) {
    fail(e.message);
  }
  if (positionals.length !== 1) fail("Give one LoCoMo result file (the per-question one, not its .summary.json).");
  const input = positionals[0];
  let file;
  try {
    file = JSON.parse(readFileSync(input, "utf8"));
  } catch (e) {
    fail(`${input} could not be read: ${e.message}`);
  }
  if (file?.benchmark !== "LoCoMo" || !Array.isArray(file.questions)) fail(`${input} is not a LoCoMo result with per-question rows (a .summary.json has none; give the file it names under resultFile).`);
  const out = args.out ?? join(dirname(input), `${basename(input).replace(/\.json$/, "")}.rescore.json`);
  if (!out.endsWith(".json")) fail("--out must name a .json file");
  if (existsSync(out)) fail(`${out} already exists; nothing is overwritten. Pass --out to write elsewhere.`);

  const manifest = readLocomoManifest();
  const dataPath = args.data ?? localPath(manifest.files.data);
  if (!existsSync(dataPath)) fail(`${dataPath} is missing: run \`node bench/locomo/download.mjs\` first.`);
  const sha256 = await sha256File(dataPath);
  if (typeof file.dataset?.sha256 !== "string") console.warn(`Warning: ${input} does not record the SHA-256 of the dataset it ran on, so it cannot be checked against ${dataPath}; each row's question and trap are still checked against the dataset's.`);
  else if (sha256 !== file.dataset.sha256) fail(`${dataPath} (SHA-256 ${sha256}) is not the dataset ${input} ran on (${file.dataset.sha256}).`);
  if (sha256 !== manifest.files.data.sha256 && !args["allow-unpinned"]) fail(`${dataPath} is not the pinned file (SHA-256 ${sha256}, dataset.json says ${manifest.files.data.sha256}). Pass --allow-unpinned to use it anyway; the output will say so.`);
  let conversations;
  try {
    conversations = loadConversations(dataPath);
  } catch (e) {
    fail(e.message);
  }

  const adversarial = rescoreAdversarialRows(file.questions, adversarialIndex(conversations));
  const summary = summarizeRescore(adversarial.results);
  const scored = confirmScored(file.questions, file.summary);
  const info = runInfo();
  const record = {
    benchmark: "LoCoMo",
    rescoreOf: { file: basename(input), commit: file.commit ?? null, date: file.date ?? null, dataset: file.dataset?.sha256 ?? null },
    date: new Date().toISOString(),
    ...info,
    dataset: { path: dataPath, sha256, verifiedAgainstManifest: sha256 === manifest.files.data.sha256 },
    scorer: { version: ADVERSARIAL_SCORER_VERSION, description: ADVERSARIAL_SCORER_DESCRIPTION },
    adversarial: { attempted: adversarial.attempted, succeeded: adversarial.succeeded, stoppedEarly: adversarial.stoppedEarly, notReached: adversarial.notReached, errors: adversarial.errors, skipped: adversarial.skipped, ...summary, fileAbstentionJudge: file.summary?.adversarial?.abstentionJudge ?? null },
    scored,
    disagreements: adversarial.results.filter((r) => typeof r.judge === "boolean" && r.judge !== r.correct),
    questions: adversarial.results,
  };
  try {
    writeJsonNew(out, record);
  } catch (e) {
    fail(e?.code === "EEXIST" ? `${out} appeared while this ran; nothing is overwritten. Pass --out to write elsewhere.` : `${out} could not be written: ${e?.message ?? e}`);
  }

  console.log(`Wrote ${out}`);
  console.log(`Category 5: attempted ${adversarial.attempted} answer(s), scored ${adversarial.succeeded}; ${adversarial.errors.length} could not be scored; ${adversarial.skipped.length} skipped (the run failed them or holds no answer; why is in "skipped")${adversarial.notReached ? `; ${adversarial.notReached} not reached after the stop` : ""}.`);
  if (summary.n) {
    console.log(`  ${pct(summary.accuracy)} right by the no-model scorer (${summary.correct} of ${summary.n}): ${Object.entries(summary.byReason).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    console.log(`  the run's abstention judge: ${summary.withJudge.judgeCorrect} of ${summary.withJudge.n}; the two agree on ${summary.withJudge.agree}; the scorer alone says right on ${summary.withJudge.scorerOnly.length}, the judge alone on ${summary.withJudge.judgeOnly.length} (listed under "disagreements")`);
  }
  console.log(`Categories 1-4: ${scored.judged} judged rows recounted; ${scored.judged ? (scored.matches ? "every count matches the file's summary" : `the recount differs from the file's summary: ${scored.differences.join("; ")}`) : "none in this file"}.`);

  if (adversarial.stoppedEarly) {
    console.log(`RESULT: the LoCoMo re-score of ${basename(input)} stopped: ${adversarial.stoppedEarly}; ${adversarial.succeeded} of ${adversarial.attempted} answers attempted were scored, ${adversarial.notReached} adversarial rows not reached; partial output in ${out}.`);
    process.exit(2);
  }
  if (adversarial.succeeded === 0 && scored.judged === 0) fail(`${basename(input)} holds no answer to re-score (attempted ${adversarial.attempted}, succeeded 0) and no judged category 1-4 row to recount.`);
  if (adversarial.attempted > 0 && adversarial.succeeded === 0) fail(`attempted ${adversarial.attempted} adversarial answers in ${basename(input)} and scored none; the reasons are in ${out}.`);
  const fivePart = summary.n ? `category 5 ${pct(summary.accuracy)} right by the no-model scorer (${summary.correct} of ${summary.n}; the run's judge said ${summary.withJudge.judgeCorrect} of ${summary.withJudge.n})` : "no category 5 answer in the file";
  const scoredPart = scored.judged ? (scored.matches ? `categories 1-4 recount matches the file (${scored.judged} judged)` : `categories 1-4 recount DIFFERS from the file (${scored.differences.length} counts)`) : "no category 1-4 verdicts";
  console.log(`RESULT: re-scored ${basename(input)} with no model call: ${fivePart}; ${scoredPart}; ${adversarial.errors.length} answers could not be scored; written to ${out}.`);
  if (scored.judged && !scored.matches) process.exit(3);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
