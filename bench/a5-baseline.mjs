#!/usr/bin/env node
// A5 regrade baseline (left out of the npm package).
//
// `node bench/a5-baseline.mjs --planned-calls 11875` is the usage steward's long run.
// `--plan` prints the budget without building, downloading or calling Claude.
// The run uses a clean library HEAD and the exact everyday Claude id from the
// adjacent `al-buddy-paperclip` checkout (`A5_AL_BUDDY_DIR` can name it explicitly).
// It uses that checkout's built steward policy and usage readings to start in
// quiet hours and check headroom before every model call.
//
// The bundle covers all 500 LongMemEval_S questions, with the committed 100-question
// dev split reported alongside its 400-question complement, and all 1,986 LoCoMo
// questions in each of the recall, full-context and no-memory arms. LoCoMo uses
// the audit's corrected key and the deterministic category-5 scorer. Each arm
// keeps its rows for paired comparisons. The LME and LoCoMo miss files record
// whether annotated evidence reached the reader so misses can be inspected by type.
//
// Complete bundles go to the ignored `bench/results/a5/<library commit>/`. If a
// run stops, the steward can rerun the same command during a later quiet window
// from the same clean commit and checkpoint directory. The checkpoints retain the
// original model pin. An interrupted process may leave `bench/results/.progress/a5.lock`
// behind. Its contents identify the launcher PID for confirming that the previous
// process and its benchmark child have exited before removing the lock.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { alBuddyRepo, stewardModule, subscriptionGate } from "./lib/a5-subscription.mjs";
import { PROGRESS_DIR, PUBLIC_RESULTS_DIR, REPO_ROOT, isoDate, runInfo, writeJson } from "./lib/run-info.mjs";
import { requireReportedModel } from "./longmemeval/answerers.mjs";
import { summarizeQa, summarizeRetrieval } from "./longmemeval/metrics.mjs";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const hash = (text) => createHash("sha256").update(text).digest("hex");
const hashFile = (path) => hash(readFileSync(path));
const relativeFile = (path) => join(REPO_ROOT, path);
const locomoQuestions = 1986;
const locomoCalls = locomoQuestions + 1540 + 99; // readers, cats 1–4 verdicts, audit corrections
const plans = [
  { name: "lme-baseline", bench: "longmemeval", questions: 500, calls: 1000,
    flags: ["--variant", "s", "--retrieval", "hybrid", "--recall-pool", "100", "--top-k", "20", "--expand", "--aggregate-top-k", "40", "--chain-of-note", "--reading", "con"] },
  ...["recall", "full-context", "no-memory"].map((arm) => ({
    name: `locomo-${arm}`, bench: "locomo", questions: locomoQuestions, calls: locomoCalls,
    flags: ["--arm", arm, "--reading", "c25", ...(arm === "recall" ? ["--retrieval", "hybrid", "--recall-pool", "100", "--top-k", "40", "--expand", "--strip-speakers", "--content-words", "--neighbours", "34", "--support-check"] : [])],
  })),
];

function flagsFor(plan, model) {
  return [...plan.flags, "--a5", "--answerer", "claude", "--judge", "claude", "--answer-model", model, "--judge-model", model, "--concurrency", "1", "--resume"];
}

function libraryHead(expected) {
  const info = runInfo();
  if (info.dirty !== false || !info.commit) throw new Error("A5 requires a clean library checkout with a known HEAD");
  if (expected && info.commit !== expected) throw new Error(`Library HEAD changed from ${expected} to ${info.commit}`);
  return info;
}

function run(command, args) {
  const outcome = spawnSync(command, args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (outcome.error) throw outcome.error;
  if (outcome.status !== 0) throw new Error(`${args[0]} stopped (${outcome.signal ?? `exit ${outcome.status}`}). See its log and checkpoints.`);
}

function resolveEverydayModel() {
  const source = readFileSync(join(alBuddyRepo(), "packages/core/src/llm/models.ts"), "utf8");
  const model = source.match(/^\s*everyday:\s*\{\s*id:\s*"(claude-[a-z]+-\d+(?:-\d+)+)"/m)?.[1];
  if (!model || !source.includes("EVERYDAY_MODEL: string = MODELS.everyday.id")) {
    throw new Error("Could not resolve the exact EVERYDAY_MODEL from Al's models.ts");
  }
  return { model, modelSourceSha256: hash(source) };
}

export function summarizeLmeSets(result, slice) {
  const devIds = new Set(slice.questionIds);
  const ids = new Set(result.questions.map((row) => row.question_id));
  if (slice.datasetSha256 !== result.dataset.sha256 || ids.size !== 500 || devIds.size !== 100 ||
      slice.questionIds.length !== 100 || [...devIds].some((id) => !ids.has(id))) {
    throw new Error("The committed LongMemEval dev slice does not match the pinned 500 questions");
  }
  const sets = {};
  for (const [name, dev] of [["dev", true], ["report", false]]) {
    const rows = result.questions.filter((row) => devIds.has(row.question_id) === dev);
    const questionIds = rows.map((row) => row.question_id).sort();
    const byType = {};
    for (const type of new Set(rows.map((row) => row.question_type))) {
      byType[type] = summarizeRetrieval(rows.filter((row) => row.question_type === type));
    }
    sets[name] = {
      questionIds, sha256: hash(JSON.stringify(questionIds)), qa: summarizeQa(rows), retrieval: summarizeRetrieval(rows), byType,
      misses: rows.filter((row) => row.label === false).map((row) => ({
        questionId: row.question_id, type: row.question_type,
        evidence: row.retrieval.skipped ?? (row.retrieval.shown.all ? "all-user-evidence-shown" : "user-evidence-missing"),
        aggregation: row.cues.aggregation,
      })),
    };
  }
  return sets;
}

export function validateArm(result, plan, manifest) {
  const { commit, model } = manifest;
  const rows = result.questions;
  if (result.commit !== commit || result.dirty !== false || result.settings.protocol !== "A5" ||
      result.summary.errors !== 0 || rows.length !== plan.questions || new Set(rows.map((row) => row.question_id)).size !== rows.length ||
      result.answerer.requestedModel !== model || result.judge.requestedModel !== model || !result.dataset.verifiedAgainstManifest) {
    throw new Error(`${plan.name} does not match the pinned, complete A5 run`);
  }
  const locomo = plan.bench === "locomo";
  if (locomo && (result.settings.arm !== plan.flags[1] || !result.auditKey.verifiedAgainstManifest || !result.fullRun || result.abstentionJudge !== null)) {
    throw new Error(`${plan.name} did not use the full audit key and the sound category-5 scorer`);
  }
  let calls = 0;
  for (const row of rows) {
    if (row.error || typeof row.hypothesis !== "string") throw new Error(`${plan.name}: incomplete answer for ${row.question_id}`);
    requireReportedModel(row.answerModels, model);
    calls += 1;
    if (locomo && row.adversarial) {
      if (typeof row.adversarialCorrect !== "boolean" || row.judgeModels) throw new Error(`Invalid category-5 score for ${row.question_id}`);
      continue;
    }
    if (typeof row.label !== "boolean" || (locomo && typeof row.labelCorrected !== "boolean")) {
      throw new Error(`${plan.name}: missing verdict for ${row.question_id}`);
    }
    requireReportedModel(row.judgeModels, model);
    calls += 1;
    if (locomo && row.correctedAnswer !== null) {
      requireReportedModel(row.judgeCorrectedModels, model);
      calls += 1;
    }
  }
  if (calls !== plan.calls) throw new Error(`${plan.name} recorded ${calls} successful calls against the expected ${plan.calls}`);
  return { attempted: rows.length, succeeded: rows.length, successfulModelCalls: calls };
}

async function main() {
  const { values } = parseArgs({ options: { "planned-calls": { type: "string" }, plan: { type: "boolean" } } });
  const plannedCalls = plans.reduce((total, plan) => total + plan.calls, 0);
  if (!values.plan && Number(values["planned-calls"]) !== plannedCalls) {
    throw new Error(`Pass --planned-calls ${plannedCalls} to match the steward's subscription budget`);
  }
  const total = plans.reduce((count, plan) => count + plan.questions, 0);
  console.log(`A5 budgets ${plannedCalls} subscription calls for ${total} question-arm pairs on a first pass.`);
  for (const plan of plans) console.log(`  ${plan.name}: ${plan.questions} questions, ${plan.calls} model calls`);
  if (values.plan) return "A5 printed its planned calls and attempted 0 questions.";

  const info = libraryHead();
  const destination = join(PUBLIC_RESULTS_DIR, "a5", info.commit);
  if (existsSync(destination)) throw new Error(`A baseline for this HEAD already exists in ${destination}`);
  mkdirSync(PROGRESS_DIR, { recursive: true });
  const stage = join(PROGRESS_DIR, `a5-${info.commit}`);
  const lockPath = join(PROGRESS_DIR, "a5.lock");
  const lock = openSync(lockPath, "wx");
  let verified = 0;
  try {
    writeFileSync(lock, `${process.pid}\n`);
    const quiet = await stewardModule("steward/quiet-hours.js");
    const now = new Date();
    if (!quiet.isQuietHours(now)) {
      const start = quiet.nextQuietHours(now);
      console.log(`A5 ${quiet.waitsForQuietHours} and is eligible from ${start.toISOString()}.`);
      await delay(start - now);
    }
    const check = await subscriptionGate();
    check();
    libraryHead(info.commit);
    mkdirSync(stage, { recursive: true });
    const pinPath = join(stage, "pin.json");
    if (!existsSync(pinPath)) {
      writeJson(`${pinPath}.tmp`, { ...info, date: isoDate(), ...resolveEverydayModel() });
      renameSync(`${pinPath}.tmp`, pinPath);
    }
    const pin = readJson(pinPath);
    console.log(`A5 pinned library ${pin.library.version} at ${pin.commit} and subscription model ${pin.model}.`);
    run("npm", ["run", "build"]);
    run(process.execPath, ["bench/longmemeval/download.mjs", "--variant", "s"]);
    run(process.execPath, ["bench/locomo/download.mjs"]);
    const slicePath = relativeFile("bench/longmemeval/dev-slice.json");
    const results = [];
    let locomoIds;
    let machine;
    for (const plan of plans) {
      check();
      libraryHead(info.commit);
      const out = join(stage, `${pin.date}-${plan.name}.json`);
      const sidecar = out.replace(/\.json$/, plan.bench === "locomo" ? ".summary.json" : ".hypotheses.jsonl");
      const flags = flagsFor(plan, pin.model);
      const script = `bench/${plan.bench}/run.mjs`;
      if (!existsSync(out) || !existsSync(sidecar)) run(process.execPath, [script, ...flags, "--out", out]);
      const result = readJson(out);
      const counts = validateArm(result, plan, pin);
      const { cpu, cores, memoryGb } = result.machine;
      const armMachine = { platform: result.platform, cpu, cores, memoryGb };
      machine ??= armMachine;
      if (JSON.stringify(machine) !== JSON.stringify(armMachine)) throw new Error(`${plan.name} used a different machine class`);
      if (plan.bench === "longmemeval") {
        writeJson(join(stage, "lme-sets.json"), summarizeLmeSets(result, readJson(slicePath)));
      } else {
        const ids = hash(JSON.stringify(result.questions.map((row) => row.question_id).sort()));
        locomoIds ??= ids;
        if (ids !== locomoIds) throw new Error(`${plan.name} used different LoCoMo question ids`);
        if (result.settings.arm === "recall") {
          writeJson(join(stage, "locomo-misses.json"), result.questions
            .filter((row) => (row.adversarial ? row.adversarialCorrect : row.labelCorrected) === false)
            .map((row) => ({
              questionId: row.question_id,
              category: row.category,
              evidence: row.retrieval.skipped ?? (row.retrieval.shown.all ? "all-evidence-shown" : "evidence-missing"),
            })));
        }
      }
      verified += counts.succeeded;
      results.push({ name: plan.name, file: basename(out), script, flags, ...counts });
    }
    libraryHead(info.commit);
    writeJson(join(stage, "baseline.json"), {
      ...pin, machine, plannedCalls, results, locomoQuestionIdsSha256: locomoIds, devSliceSha256: hashFile(slicePath),
      readerPromptSha256: Object.fromEntries(["longmemeval", "locomo"].map((bench) => [bench, hashFile(relativeFile(`bench/${bench}/prompts.mjs`))])),
    });
    mkdirSync(join(PUBLIC_RESULTS_DIR, "a5"), { recursive: true });
    renameSync(stage, destination);
    return `A5 recorded ${total} successful question-arm pairs out of ${total} required in bench/results/a5/${info.commit}.`;
  } catch (error) {
    console.error(`A5 validated ${verified} of ${total} required question-arm pairs in complete arms.`);
    throw error;
  } finally {
    closeSync(lock);
    rmSync(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(`RESULT: ${await main()}`);
  } catch (error) {
    console.error(error.message);
    console.log("RESULT: A5 stopped before recording a complete baseline and reported the reason in its log.");
    process.exitCode = 1;
  }
}
