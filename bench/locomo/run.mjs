#!/usr/bin/env node
// Usage: npm run build && node bench/locomo/download.mjs && node bench/locomo/run.mjs --expand
//
// Runs LoCoMo against this library: each of the ten conversations goes into a
// fresh store, every question is recalled against it, the reader answers from
// what recall shows it, and the judge grades the answer — against the
// published key and, for the 99 answers the independent audit corrects,
// against the corrected key too. The 446 adversarial questions are reported
// beside the 1,540, never in them. Writes RESULTS_DIR/<date>-locomo-full.json
// for every question answered and judged, <date>-locomo.json for anything less
// (settings, model ids, commit, every count, every answer), and beside it the
// same name with .summary.json (the scoreboard, no per-question rows). The
// last line printed is "RESULT: ...". See bench/locomo/README.md.
import "../lib/background.mjs"; // first: caps onnx threads and lowers priority before any model loads
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { PROGRESS_DIR, RESULTS_DIR, REPO_ROOT, isoDate, resultPath, runInfo, writeJson } from "../lib/run-info.mjs";
import { DEFAULT_SYSTEM_PROMPT, UsageLimitError, answererFromSpec, runProcess, subscriptionEnv } from "../longmemeval/answerers.mjs";
import { sha256File } from "../longmemeval/download.mjs";
import { SCORING_SOURCE as LONGMEMEVAL_JUDGE_SOURCE } from "../longmemeval/prompts.mjs";
import { CATEGORY_SIZES, loadAuditKey, loadConversations, selectQuestions } from "./dataset.mjs";
import { localPath, readLocomoManifest } from "./download.mjs";
import { ADVERSARIAL_SCORER_DESCRIPTION, ADVERSARIAL_SCORER_VERSION } from "./adversarial.mjs";
import { ARMS, runLocomo } from "./harness.mjs";
import { RECALL_POOL } from "./memory.mjs";
import { REGRESSION_POINTS, compareToBaseline, regressionGuard, scoreTable, summarize } from "./metrics.mjs";
import { CONTEXT_TEMPLATE_DESCRIPTION, JUDGE_SYSTEM, KEYWORD_RULE_SOURCE, PROMPTS_SHA256, PROMPTS_SOURCE, READING_TEMPLATES } from "./prompts.mjs";
import { SUPPORT_CHECK_DESCRIPTION } from "./support.mjs";

/** Every way out prints its outcome as the last line. */
const fail = (message, code = 1) => {
  console.error(message);
  console.log(`RESULT: the LoCoMo run did not finish: ${message.split("\n")[0]}`);
  process.exit(code);
};

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      data: { type: "string" },
      audit: { type: "string" },
      conversations: { type: "string" },
      categories: { type: "string" },
      arm: { type: "string", default: "recall" },
      retrieval: { type: "string", default: "hybrid" },
      "top-k": { type: "string", default: "40" },
      "recall-pool": { type: "string", default: String(RECALL_POOL) },
      expand: { type: "boolean", default: false },
      "strip-speakers": { type: "boolean", default: false },
      "content-words": { type: "boolean", default: false },
      neighbours: { type: "string", default: "0" },
      "support-check": { type: "boolean", default: false },
      baseline: { type: "string" },
      reading: { type: "string", default: "c25" },
      answerer: { type: "string", default: "claude" },
      "answer-model": { type: "string", default: "sonnet" },
      judge: { type: "string", default: "claude" },
      "judge-model": { type: "string", default: "sonnet" },
      "claude-bin": { type: "string", default: "claude" },
      concurrency: { type: "string", default: "4" },
      out: { type: "string" },
      resume: { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
      "allow-unpinned": { type: "boolean", default: false },
      "wait-on-limit": { type: "string", default: "0" },
      a5: { type: "boolean", default: false },
    },
  }));
} catch (e) {
  fail(e.message);
}

/** How many usage-limit waits one run may take before it stops for good. */
const MAX_LIMIT_WAITS = 12;

const int = (name, min) => {
  const n = Number(args[name]);
  if (!Number.isInteger(n) || n < min) fail(`--${name} must be an integer >= ${min} (got ${args[name]})`);
  return n;
};

// --- the arm and the options, checked before anything is loaded ------------------
if (args.out !== undefined && !args.out.endsWith(".json")) fail("--out must name a .json file");
const arm = args.arm;
if (!ARMS.includes(arm)) fail(`--arm must be ${ARMS.join(", ")} (got ${arm})`);
const recallArm = arm === "recall";
if (!recallArm) {
  // These shape recall or read its turns; an arm that shows the whole conversation or nothing has none.
  const recallOnly = [
    ["expand", args.expand],
    ["strip-speakers", args["strip-speakers"]],
    ["content-words", args["content-words"]],
    ["neighbours", Number(args.neighbours) !== 0],
    ["support-check", args["support-check"]],
    ["retrieval", args.retrieval !== "hybrid"],
    ["top-k", Number(args["top-k"]) !== 40],
    ["recall-pool", Number(args["recall-pool"]) !== RECALL_POOL],
  ]
    .filter(([, on]) => on)
    .map(([name]) => `--${name}`);
  if (recallOnly.length) fail(`--arm ${arm} shows no recall, so ${recallOnly.join(", ")} cannot apply; leave ${recallOnly.length === 1 ? "it" : "them"} off.`);
  if (args.answerer === "none") fail(`--arm ${arm} measures the reader, so it needs an answerer (got --answerer none).`);
}
if (!["hybrid", "keyword"].includes(args.retrieval)) fail(`--retrieval must be hybrid or keyword (got ${args.retrieval})`);
if (!READING_TEMPLATES[args.reading]) fail(`--reading must be ${Object.keys(READING_TEMPLATES).join(" or ")} (got ${args.reading})`);
const topK = int("top-k", 1);
const neighbours = int("neighbours", 0);
if (neighbours > topK) fail(`--neighbours must be at most --top-k (${topK}); got ${neighbours}`);
const recallPool = int("recall-pool", 1);
const concurrency = int("concurrency", 1);
const waitOnLimitMinutes = int("wait-on-limit", 0);
// An earlier run's summary to set this one beside, category by category; read before anything runs, so a bad path costs nothing.
let baseline = null;
if (args.baseline !== undefined) {
  try {
    const file = JSON.parse(readFileSync(args.baseline, "utf8"));
    if (!file?.summary?.scored || !file.summary.adversarial) throw new Error("it holds no LoCoMo summary");
    // A run from before the arms existed was a recall run.
    const baselineArm = file.settings?.arm ?? "recall";
    if (baselineArm !== arm) throw new Error(`it is a ${baselineArm} run and this is a ${arm} run; compare runs of the same arm`);
    baseline = { path: args.baseline, commit: file.commit ?? null, settings: file.settings ?? null, summary: file.summary };
  } catch (e) {
    fail(`--baseline ${args.baseline}: ${e.message}`);
  }
}

// --- the library, as built -------------------------------------------------
const distEntry = join(REPO_ROOT, "dist", "index.js");
if (!existsSync(distEntry)) fail("dist/ is missing: run `npm run build` first (the benchmark measures the built package).");
const lib = await import(pathToFileURL(distEntry).href);

// --- the data and the audit key, checked against their pins ----------------
const manifest = readLocomoManifest();
const pins = {};
const localFiles = {};
for (const [key, flag] of [["data", "data"], ["audit", "audit"]]) {
  const file = manifest.files[key];
  const path = args[flag] ?? localPath(file);
  if (!existsSync(path)) fail(`${path} is missing: run \`node bench/locomo/download.mjs\` first.`);
  const sha256 = await sha256File(path);
  pins[key] = { repo: file.repo, commit: file.commit, path: file.path, sha256, verifiedAgainstManifest: sha256 === file.sha256 };
  localFiles[key] = path;
  if (sha256 !== file.sha256 && !args["allow-unpinned"]) fail(`${path} is not the pinned file (SHA-256 ${sha256}, dataset.json says ${file.sha256}). Pass --allow-unpinned to run it anyway; the result will say so.`);
}
let conversations;
let auditKey;
try {
  conversations = loadConversations(localFiles.data);
  auditKey = loadAuditKey(localFiles.audit, conversations);
} catch (e) {
  fail(e.message);
}
const categories = args.categories ? args.categories.split(",").map((c) => Number(c.trim())) : [];
let selected;
try {
  selected = selectQuestions(conversations, { ...(args.conversations !== undefined ? { conversations: int("conversations", 1) } : {}), ...(categories.length ? { categories } : {}) });
} catch (e) {
  fail(`--categories: ${e.message}`);
}
const questions = selected.flatMap((c) => c.questions);
if (questions.length === 0) fail("No questions selected.");
const info = runInfo();
if (args.a5 && (info.dirty !== false || waitOnLimitMinutes || baseline || selected.length !== 10 ||
    categories.length || Object.values(pins).some((pin) => !pin.verifiedAgainstManifest))) {
  fail("--a5 requires a clean tree, the full pinned data and key, and a run without wait-on-limit or an earlier comparison");
}

// --- retrieval, reader and judges ------------------------------------------------
const embedder = recallArm && args.retrieval === "hybrid" ? new lib.LocalEmbedder() : undefined;
if (embedder) {
  try {
    await embedder.embed(["warm-up"]);
  } catch (e) {
    fail(`Hybrid retrieval needs the on-device embedder (optional dependency @huggingface/transformers, and a one-time model download): ${e.message}\nOr pass --retrieval keyword.`);
  }
}
const claudeCommand = [args["claude-bin"]];
let answerer;
let judge;
let abstentionJudge;
try {
  const claudeOptions = args.a5 ? await (await import("../lib/a5-subscription.mjs")).a5ClaudeOptions(args) : undefined; // maintainers' runs only, not in the npm package
  answerer = answererFromSpec(args.answerer, { model: args["answer-model"], claudeCommand, claudeOptions });
  judge = answerer ? answererFromSpec(args.judge, { model: args["judge-model"], system: JUDGE_SYSTEM, claudeCommand, claudeOptions }) : null;
  abstentionJudge = answerer && !args.a5 ? answererFromSpec(args.judge, { model: args["judge-model"], claudeCommand }) : null;
} catch (e) {
  fail(e.message);
}
let claudeVersion = null;
if (answerer && [args.answerer, args.judge].includes("claude")) {
  const v = await runProcess([...claudeCommand, "--version"], "", { env: subscriptionEnv(), timeoutMs: 30_000 }).catch(() => null);
  claudeVersion = v && v.code === 0 ? v.stdout.trim() : null;
  if (!claudeVersion) fail(`\`${args["claude-bin"]} --version\` failed: is the Claude Code CLI installed and logged in with a subscription?`);
}

// --- settings, and where a partial run is kept ---------------------------------
const ARM_DESCRIPTIONS = {
  "full-context": "full-context baseline: no memory is built and nothing is recalled; the reader is shown every turn of the conversation (bench/locomo/memory.mjs conversationTurns), in the same context template",
  "no-memory": "negative control: no memory is built and nothing is recalled; the reader is shown the context template's heading and no turn, so it answers from the question alone",
};
const selection = { conversations: selected.length, categories: categories.length ? categories : null, questions: questions.length };
// The full-context and no-memory arms build no store and recall nothing, so they record none of recall's settings.
const armSettings = {
  selection,
  arm,
  armDescription: ARM_DESCRIPTIONS[arm],
  shown: arm === "full-context" ? "every turn of the conversation" : "no turn",
  reading: args.reading,
  context: CONTEXT_TEMPLATE_DESCRIPTION,
  concurrency,
};
const recallSettings = {
  selection,
  arm,
  store: "SqliteMemoryStore(':memory:'), a fresh one per conversation, every question of it asked of the same store",
  ingestion: "one memory per turn, its text \"<speaker>: <text>\" plus \" [shares <caption>]\" for a shared photo; both speakers UserInput, memoryType Conversation, validFrom = the session's date, decayRate 0; nothing extracted or summarised",
  retrieval: args.retrieval,
  embedder: embedder ? { model: embedder.model, modelVersion: embedder.modelVersion, dimensions: embedder.dimensions } : null,
  recall: `HybridRetriever.recall(${args["strip-speakers"] ? "the question without the speakers' names" : "question"}, { limit: ${recallPool}${recallPool !== RECALL_POOL ? `, candidates: ${Math.ceil(recallPool / 2)}` : ""}${args.expand ? ", expand: { now: the date of the conversation's last session }" : ""}${args["content-words"] ? ", contentWords: true" : ""} })`,
  expand: args.expand,
  ...(args["strip-speakers"]
    ? { query: "bench/locomo/memory.mjs recallQuery: the question with both speakers' names (and any possessive 's) taken out, as asked when two or more words are left; every stored turn begins with its speaker's name, so the name says whose memory to search, not what to search for; the row's recallQuery holds it when it differs" }
    : {}),
  contentWords: args["content-words"],
  topK,
  neighbours,
  shown: neighbours
    ? `the first ${neighbours} recalled turns, then the turn after and the turn before each of them in its session (best-ranked first), then the rest of what recall returned, until ${topK} (bench/locomo/memory.mjs showTurns)`
    : `the first ${topK} recalled turns`,
  supportCheck: args["support-check"] ? SUPPORT_CHECK_DESCRIPTION : null,
  reading: args.reading,
  context: args["support-check"] ? `${CONTEXT_TEMPLATE_DESCRIPTION}; when the support check fires, then a blank line and its note` : CONTEXT_TEMPLATE_DESCRIPTION,
  concurrency,
  recallTiming: "per question, the wall-clock and CPU time of the HybridRetriever.recall call alone, recalls run one at a time with nothing else in this process",
};
const settings = { ...(recallArm ? recallSettings : armSettings), ...(args.a5 ? { protocol: "A5" } : {}) };
const describe = (a) => (a ? { ...a.describe(), ...(a.kind === "claude-cli" ? { cliVersion: claudeVersion } : {}) } : null);
const answererInfo = describe(answerer);
const judgeInfo = describe(judge);
const abstentionJudgeInfo = describe(abstentionJudge);
const runKey = createHash("sha256")
  .update(JSON.stringify({ pins, commit: info.commit, settings: { ...settings, concurrency: undefined }, answererInfo, judgeInfo, abstentionJudgeInfo, ids: questions.map((q) => q.question_id) }))
  .digest("hex")
  .slice(0, 16);
const progressPath = join(PROGRESS_DIR, `locomo-${runKey}.jsonl`);
mkdirSync(PROGRESS_DIR, { recursive: true });
/**
 * Each question's row in the progress file: the latest one, except that an
 * error never replaces a good row (a retried question appends a new row).
 */
const readProgress = () => {
  const rows = new Map();
  if (!existsSync(progressPath)) return rows;
  for (const line of readFileSync(progressPath, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    const before = rows.get(row.question_id);
    if (!before || before.error || !row.error) rows.set(row.question_id, row);
  }
  return rows;
};
/** The questions the progress file already holds a good row for. */
const readDone = () => new Map([...readProgress()].filter(([, row]) => !row.error));
let done = new Map();
if (existsSync(progressPath) && readFileSync(progressPath, "utf8").trim() !== "") {
  if (args.fresh) writeFileSync(progressPath, "");
  else if (!args.resume) fail(`A partial run with these exact settings is in ${progressPath}.\nPass --resume to continue it, or --fresh to start over.`);
  else {
    try {
      done = readDone();
    } catch (e) {
      fail(`${progressPath} could not be read (${e.message}); pass --fresh to start over.`);
    }
  }
}
const todo = questions.filter((q) => !done.has(q.question_id));
const corrected = questions.filter((q) => auditKey.has(q.question_id)).length;
const adversarialCount = questions.filter((q) => q.adversarial).length;
console.log(
  `LoCoMo: ${selected.length} conversation(s), ${questions.length} questions (${questions.length - adversarialCount} scored, ${adversarialCount} adversarial; ${corrected} with an audit-corrected answer; ${done.size} already done), ` +
    `${recallArm ? `retrieval ${args.retrieval}${args.expand ? " with expand" : ""}, top ${topK} turns` : `arm ${arm} (${settings.shown} shown, no recall)`}, reading ${args.reading}, ` +
    `answerer ${answererInfo ? `${answererInfo.kind} ${answererInfo.requestedModel ?? answererInfo.command}` : "none"}, judge ${judgeInfo ? `${judgeInfo.kind} ${judgeInfo.requestedModel ?? judgeInfo.command}` : "none"}` +
    `${answerer ? `, up to ${todo.length + todo.filter((q) => q.adversarial ? abstentionJudge : judge).length + (judge ? todo.filter((q) => auditKey.has(q.question_id)).length : 0)} model calls` : ""}.`,
);
for (const [key, pin] of Object.entries(pins)) if (!pin.verifiedAgainstManifest) console.log(`WARNING: ${localFiles[key]} (${key}) is not verified against dataset.json; the result will record that.`);

// --- the run ---------------------------------------------------------------------
let finished = done.size;
const started = Date.now();
const loadAtStart = loadavg().map((x) => Math.round(x * 100) / 100);
const onRow = (row) => {
  appendFileSync(progressPath, `${JSON.stringify(row)}\n`);
  finished += 1;
  const shown = row.retrieval?.shown;
  const verdict = row.error
    ? `ERROR ${row.error}`
    : typeof row.label === "boolean"
      ? `${row.label ? "correct" : "wrong"}${typeof row.labelCorrected === "boolean" && row.labelCorrected !== row.label ? ` (${row.labelCorrected ? "correct" : "wrong"} by the corrected key)` : ""}`
      : row.hypothesis !== undefined
        ? "answered"
        : "retrieved";
  console.log(`[${finished}/${questions.length}] ${row.question_id} cat ${row.category}${shown ? ` evidence shown ${shown.found}/${shown.evidence}` : ""}${row.recall ? ` recall ${Math.round(row.recall.ms)}ms` : ""} ${verdict}`);
};
// A usage limit stops the pass once the questions in flight finish. With --wait-on-limit N the
// run sleeps N minutes and carries on from the progress file (at most MAX_LIMIT_WAITS times);
// without it, the same command with --resume carries on.
let attemptedTotal = 0;
let succeededTotal = 0;
for (let waits = 0; ; ) {
  try {
    const passRows = await runLocomo(lib, selected, { arm, embedder, expand: args.expand, stripSpeakers: args["strip-speakers"], contentWords: args["content-words"], neighbours, support: args["support-check"], recallPool, topK, reading: args.reading, answerer, judge, abstentionJudge, auditKey }, { concurrency, onRow, done: new Set(done.keys()) });
    attemptedTotal += passRows.length;
    succeededTotal += passRows.filter((r) => !r.error).length;
    break;
  } catch (e) {
    attemptedTotal += e.attempted ?? 0;
    succeededTotal += e.succeeded ?? 0;
    let goodRows = null;
    try {
      goodRows = readDone().size;
    } catch (readError) {
      console.error(`The progress file could not be read back: ${readError.message}`);
    }
    if (e instanceof UsageLimitError && waitOnLimitMinutes > 0 && waits < MAX_LIMIT_WAITS && goodRows !== null) {
      waits += 1;
      console.log(`\n${e.message}\nWaiting ${waitOnLimitMinutes} min for the limit to reset (wait ${waits} of ${MAX_LIMIT_WAITS}); ${goodRows} of ${questions.length} questions are done.`);
      await new Promise((r) => setTimeout(r, waitOnLimitMinutes * 60_000));
      done = readDone();
      finished = done.size;
      continue;
    }
    const kept = goodRows === null ? "an unreadable number" : `${goodRows} of ${questions.length}`;
    console.error(`\nStopped: ${e.message}\nAttempted ${attemptedTotal} question(s) in this run, succeeded ${succeededTotal}; ${kept} questions have a good row in ${progressPath}. Run the same command with --resume to continue.`);
    console.log(`RESULT: the LoCoMo run stopped (${e.message}) after ${succeededTotal} of ${attemptedTotal} questions attempted in this run succeeded; ${kept} questions are done in the progress file, and --resume continues it.`);
    process.exit(2);
  }
}

// --- the result ----------------------------------------------------------------------
const byId = readProgress();
const rows = questions.map((q) => byId.get(q.question_id)).filter(Boolean);
const summary = summarize(rows);
if (summary.questions === summary.errors) fail(`Attempted ${summary.questions} question(s), succeeded 0; errors are recorded in ${progressPath}.`);
if (args.a5 && (rows.length !== questions.length || summary.errors)) {
  fail(`Attempted ${rows.length} of ${questions.length} questions and succeeded on ${rows.length - summary.errors}. Retry with --resume using ${progressPath}.`);
}
const comparison = baseline ? compareToBaseline(summary, baseline.summary) : null;
// Every question of all ten conversations, answered and judged: `<date>-locomo-full.json`. Anything less: `<date>-locomo.json`.
// The other arms carry their name: `<date>-locomo-full-context-full.json`, `<date>-locomo-no-memory.json`.
const fullRun = selected.length === conversations.length && categories.length === 0 && answerer !== null && judge !== null;
const out = args.out ?? resultPath(RESULTS_DIR, isoDate(), `locomo${recallArm ? "" : `-${arm}`}${fullRun ? "-full" : ""}`);
const summaryOut = out.replace(/\.json$/, ".summary.json");
const head = {
  benchmark: "LoCoMo",
  date: new Date().toISOString(),
  ...info,
  dataset: { name: manifest.name, paper: manifest.paper, ...pins.data, categorySizes: CATEGORY_SIZES },
  auditKey: { ...pins.audit, corrections: auditKey.size, rule: "the audit's correct_answer for every entry whose error_type is not WRONG_CITATION; every other question keeps its published answer" },
  scoring: {
    readerPrompt: `${PROMPTS_SOURCE} (online_api.default, the "${args.reading}" answer prompt; file SHA-256 ${PROMPTS_SHA256})`,
    judgePrompt: `${PROMPTS_SOURCE} (llm_judge.system_prompt and user_prompt)`,
    label: "the last {\"label\": ...} object in the judge's response; with none, the one of CORRECT / WRONG it holds (bench/locomo/prompts.mjs judgeLabel)",
    scored: "categories 1-4 (1,540 questions); accuracy = judged CORRECT / judged",
    corrected: "the same answer judged again against the audit's correct_answer where the audit changes it; every other question keeps its first verdict",
    adversarial: `category 5, reported beside the scored ones and never in them. soundScorer (${ADVERSARIAL_SCORER_VERSION}): ${ADVERSARIAL_SCORER_DESCRIPTION}. abstentionJudge: LongMemEval's official abstention judge prompt (${LONGMEMEVAL_JUDGE_SOURCE}), with the explanation in bench/locomo/prompts.mjs adversarialExplanation, the CLI's neutral system prompt ("${DEFAULT_SYSTEM_PROMPT}") and LongMemEval's yes/no rule; not an official LoCoMo grader, none exists. keywordRule: LoCoMo's own (${KEYWORD_RULE_SOURCE})`,
    note: judgeInfo ? "The judge model is the one named under `judge`, not the gpt-4o-mini most published LoCoMo numbers use." : "Not judged.",
  },
  settings,
  machine: { cpu: cpus()[0]?.model ?? null, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), loadAverage: { atStart: loadAtStart, atEnd: loadavg().map((x) => Math.round(x * 100) / 100) } },
  answerer: answererInfo,
  judge: judgeInfo,
  abstentionJudge: abstentionJudgeInfo,
  wallClockSeconds: Math.round((Date.now() - started) / 1000),
  fullRun,
  ...(baseline ? { baseline: { file: baseline.path, commit: baseline.commit, regressionPoints: REGRESSION_POINTS, ...comparison } } : {}),
};
writeJson(out, { ...head, summary, questions: rows });
// The same run without its per-question rows: the scoreboard (published and corrected key side
// by side, category 5 on its own row) and the summary, small enough to read and diff.
writeJson(summaryOut, { ...head, resultFile: basename(out), table: scoreTable(summary), summary });
if (summary.errors === 0) rmSync(progressPath, { force: true });

const pct = (x) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);
console.log(`\nWrote ${out} and ${summaryOut}`);
console.log(`Attempted ${summary.questions} question(s), succeeded ${summary.questions - summary.errors}.`);
const sc = summary.scored;
if (sc.published.n) {
  console.log(`Scored (categories 1-4): ${pct(sc.published.accuracy)} against the published key (${sc.published.correct}/${sc.published.n}), ${pct(sc.corrected.accuracy)} against the audit's corrected key (${sc.corrected.correct}/${sc.corrected.n})`);
  for (const [c, v] of Object.entries(sc.byCategory)) console.log(`  category ${c} (n=${v.size}): ${pct(v.published.accuracy).padStart(6)} published, ${pct(v.corrected.accuracy).padStart(6)} corrected  (${v.published.n} judged)`);
  console.log(`  the corrected key changed ${sc.keyChanged.questions} answers: ${sc.keyChanged.wrongToCorrect} verdicts went wrong → correct, ${sc.keyChanged.correctToWrong} correct → wrong`);
}
const adv = summary.adversarial;
const ss = adv.soundScorer;
if (adv.keywordRule.n) {
  console.log(`Adversarial (category 5, n=${adv.size}, not in the score): ${pct(ss.accuracy)} by the no-model scorer (${ss.correct} of ${ss.n}), ${pct(adv.abstentionJudge.accuracy)} by the abstention judge (${adv.abstentionJudge.correct} of ${adv.abstentionJudge.n} judged), ${pct(adv.keywordRule.accuracy)} by LoCoMo's keyword rule (${adv.keywordRule.correct} of ${adv.keywordRule.n})`);
  console.log(`  scorer reasons: ${Object.entries(ss.byReason).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}; scorer and judge agree on ${ss.withJudge.agree} of ${ss.withJudge.n} (scorer only right ${ss.withJudge.scorerOnly}, judge only ${ss.withJudge.judgeOnly}; bench/locomo/rescore.mjs lists them)`);
}
const rs = summary.retrieval.scored;
if (recallArm) {
  console.log(`Retrieval, scored questions (${rs.n}; ${rs.skipped} with no evidence turn skipped): every evidence turn shown in ${pct(rs.shownAllEvidence)}, ${pct(rs.shownEvidenceTurns)} of evidence turns shown, any@10 ${pct(rs.at["any@10"])}, all@10 ${pct(rs.at["all@10"])}, all@50 ${pct(rs.at["all@50"])}`);
  for (const [c, v] of Object.entries(summary.retrieval.byCategory)) console.log(`  category ${c} (n=${v.size}): all evidence shown ${pct(v.shownAllEvidence).padStart(6)}  (${v.n} counted)`);
} else console.log(`No retrieval: the ${arm} arm showed ${settings.shown} to every question.`);
if (summary.recall) console.log(`Recall time (the recall call alone, ${summary.recall.n} questions): p50 ${summary.recall.ms.p50} ms, p95 ${summary.recall.ms.p95} ms`);
const rt = summary.reader.inputTokensPerQuestion;
if (rt) console.log(`Reader input tokens per question: mean ${rt.mean}, p50 ${rt.p50}, p95 ${rt.p95} (${summary.reader.inputTokensReported} answers reported usage)`);
console.log(`Model calls: ${summary.calls.answer} answers, ${summary.calls.judge} verdicts, ${summary.calls.judgeCorrected} against the corrected key.`);
if (summary.supportCheck) {
  const by = Object.entries(summary.supportCheck.byCategory).map(([c, v]) => `category ${c} ${v.fired} of ${v.questions}`).join(", ");
  console.log(`Support check fired on ${summary.supportCheck.fired} of ${summary.supportCheck.questions} questions: ${by}.`);
}
const signedPts = (x) => (x === null ? "" : ` (${x > 0 ? "+" : ""}${x.toFixed(1)} pts)`);
/** One category's before → after, for the comparison lines and the RESULT line. */
const compareLine = (r) => {
  const head = r.category === 5 ? "abstaining" : "correct";
  const acc = `${pct(r.before?.accuracy)} → ${pct(r.after.accuracy)} ${head}${signedPts(r.change.accuracy)}`;
  const cor = r.category === 5 ? `, ${pct(r.before?.sound)} → ${pct(r.after.sound)} by the no-model scorer${signedPts(r.change.sound ?? null)}` : `, ${pct(r.before?.corrected)} → ${pct(r.after.corrected)} by the corrected key${signedPts(r.change.corrected)}`;
  return `category ${r.category}: ${acc}${cor}, every evidence turn shown ${pct(r.before?.shownAllEvidence)} → ${pct(r.after.shownAllEvidence)}`;
};
let comparisonLine = "";
if (comparison) {
  console.log(`\nBeside ${baseline.path} (commit ${baseline.commit ?? "unknown"}):`);
  for (const r of comparison.categories) console.log(`  ${compareLine(r)}${r.regressed ? `  REGRESSION (more than ${REGRESSION_POINTS} point)` : ""}`);
  console.log(`  recall p50: ${comparison.recallP50Ms.before ?? "—"} ms → ${comparison.recallP50Ms.after ?? "—"} ms (each over the questions its run asked)`);
  const ran = new Set(comparison.categories.map((r) => r.category));
  const unrun = [2, 4].filter((c) => !ran.has(c));
  const { measured, regressed } = regressionGuard(comparison);
  const guard = measured.length === 0 ? "no answer judged or scored, so no accuracy compared" : regressed.length ? `categories ${regressed.join(", ")} fell by more than ${REGRESSION_POINTS} point` : `no category run fell by more than ${REGRESSION_POINTS} point`;
  comparisonLine = `${comparison.categories.filter((r) => measured.includes(r.category) || r.after.shownAllEvidence !== null).map(compareLine).join("; ")}; recall p50 ${comparison.recallP50Ms.before ?? "—"} → ${comparison.recallP50Ms.after ?? "—"} ms; ${guard}${unrun.length ? ` (categories ${unrun.join(" and ")} not run)` : ""}`;
}
if (summary.errors) console.log(`${summary.errors} question(s) failed and are not in any number; see "error" in the result file. Run the same command with --resume to retry just those (progress: ${progressPath}).`);
const retrievalLine = recallArm ? `every evidence turn shown for ${pct(rs.shownAllEvidence)} of ${rs.n} scored questions` : `no recall, ${settings.shown} shown`;
const adversarialLine = ss.n
  ? `${pct(ss.accuracy)} of ${ss.n} adversarial questions right by the no-model scorer and ${adv.abstentionJudge.n ? `${pct(adv.abstentionJudge.accuracy)} of ${adv.abstentionJudge.n} judged abstaining` : "none judged"}`
  : "no adversarial question answered";
const headline = sc.published.n
  ? `${pct(sc.published.accuracy)} of ${sc.published.n} judged scored questions correct against the published key and ${pct(sc.corrected.accuracy)} against the audit's corrected key; ${adversarialLine}; ${retrievalLine}`
  : summary.answered
    ? `${summary.answered} questions answered and not judged; ${adversarialLine}; ${retrievalLine}`
    : `retrieval only, ${retrievalLine}`;
const vs = comparison ? ` Beside ${basename(baseline.path)}: ${comparisonLine}.` : "";
console.log(`RESULT: LoCoMo${recallArm ? "" : ` (${arm} arm)`} ${headline}; ${summary.questions - summary.errors} of ${summary.questions} questions succeeded; written to ${out}, summary in ${basename(summaryOut)}.${vs}`);
