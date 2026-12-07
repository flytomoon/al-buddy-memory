import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { summarize } from "./metrics.mjs";

/**
 * The two LoCoMo command lines, run as a user runs them: every refusal ends in
 * a non-zero exit and a "RESULT:" last line, before any model, embedder or
 * dataset is loaded.
 */
const here = new URL(".", import.meta.url).pathname;
const runCli = (script: string, args: string[]) => {
  const r = spawnSync(process.execPath, [join(here, script), ...args], { encoding: "utf8", timeout: 60_000 });
  const lines = r.stdout.trim().split("\n");
  return { code: r.status, stderr: r.stderr, last: lines.at(-1) ?? "" };
};

function tmp(name: string, value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "locomo-cli-"));
  const path = join(dir, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

describe("run.mjs — the arms refuse what does not apply to them", () => {
  for (const [arm, flags, refused] of [
    ["full-context", ["--expand"], "--expand"],
    ["full-context", ["--neighbours", "4", "--support-check"], "--neighbours, --support-check"],
    ["no-memory", ["--top-k", "10"], "--top-k"],
    ["no-memory", ["--retrieval", "keyword"], "--retrieval"],
    ["no-memory", ["--recall-pool", "60"], "--recall-pool"],
  ] as const) {
    it(`--arm ${arm} ${flags.join(" ")} is refused`, () => {
      const r = runCli("run.mjs", ["--arm", arm, ...flags]);
      expect(r.code).toBe(1);
      expect(r.last).toBe(`RESULT: the LoCoMo run did not finish: --arm ${arm} shows no recall, so ${refused} cannot apply; leave ${refused.includes(",") ? "them" : "it"} off.`);
    });
  }

  it("an arm with no answerer, or an unknown arm, is refused", () => {
    expect(runCli("run.mjs", ["--arm", "no-memory", "--answerer", "none"]).last).toMatch(/needs an answerer/);
    expect(runCli("run.mjs", ["--arm", "sideways"]).last).toMatch(/--arm must be recall, full-context, no-memory \(got sideways\)/);
  });

  it("a baseline from another arm is refused; one from before the arms existed counts as a recall run", () => {
    const old = tmp("old.summary.json", { summary: { scored: {}, adversarial: {} }, settings: { expand: true } });
    const r = runCli("run.mjs", ["--arm", "no-memory", "--baseline", old]);
    expect(r.code).toBe(1);
    expect(r.last).toMatch(/--baseline .*: it is a recall run and this is a no-memory run; compare runs of the same arm/);
  });
});

describe("rescore.mjs — re-scoring a written result file", () => {
  // A one-conversation dataset in LoCoMo's shape, and a result file that ran on it.
  const data = [
    {
      sample_id: "conv-x",
      conversation: {
        speaker_a: "Ana",
        speaker_b: "Ben",
        session_1_date_time: "1:56 pm on 8 May, 2023",
        session_1: [
          { speaker: "Ana", dia_id: "D1:1", text: "I adopted a puppy named Biscuit yesterday." },
          { speaker: "Ben", dia_id: "D1:2", text: "I ran a charity race last Saturday." },
        ],
      },
      qa: [
        { question: "What is the name of Ana's puppy?", answer: "Biscuit", evidence: ["D1:1"], category: 4 },
        { question: "What did Ana realize after her charity race?", adversarial_answer: "self-care is important", evidence: ["D1:2"], category: 5 },
      ],
    },
  ];
  const dataPath = tmp("locomo10.json", data);
  const sha256 = createHash("sha256").update(readFileSync(dataPath)).digest("hex");
  const rows = [
    { question_id: "locomo_0_qa0", sample_id: "conv-x", category: 4, adversarial: false, question: data[0].qa[0].question, correctedAnswer: null, hypothesis: "Biscuit", label: true, labelCorrected: true },
    { question_id: "locomo_0_qa1", sample_id: "conv-x", category: 5, adversarial: true, question: data[0].qa[1].question, adversarialAnswer: "self-care is important", hypothesis: "Ben, not Ana, ran the race.", label: false, keywordRule: false },
  ];
  const result = (extra: Record<string, unknown> = {}) => ({ benchmark: "LoCoMo", dataset: { sha256 }, summary: summarize(rows), questions: rows, ...extra });

  it("re-scores category 5, confirms categories 1-4 from the rows, writes beside the file, and never overwrites", () => {
    const input = tmp("run.json", result());
    const r = runCli("rescore.mjs", [input, "--data", dataPath, "--allow-unpinned"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.last).toMatch(/^RESULT: re-scored run\.json with no model call: category 5 100\.0% right by the no-model scorer \(1 of 1; the run's judge said 0 of 1\); categories 1-4 recount matches the file \(1 judged\); 0 answers could not be scored/);
    const out = JSON.parse(readFileSync(input.replace(/\.json$/, ".rescore.json"), "utf8"));
    expect(out.adversarial).toMatchObject({ attempted: 1, succeeded: 1, notReached: 0, byReason: { "premise-rejected": 1 } });
    expect(out.disagreements).toEqual([expect.objectContaining({ question_id: "locomo_0_qa1", correct: true, judge: false })]);
    expect(out.dataset.verifiedAgainstManifest).toBe(false);
    const again = runCli("rescore.mjs", [input, "--data", dataPath, "--allow-unpinned"]);
    expect(again.code).toBe(1);
    expect(again.last).toMatch(/already exists; nothing is overwritten/);
  });

  it("a recount that differs from the file's summary exits 3 and names it", () => {
    const summary = summarize(rows);
    const input = tmp("off.json", result({ summary: { ...summary, scored: { ...summary.scored, published: { ...summary.scored.published, correct: 0 } } } }));
    const r = runCli("rescore.mjs", [input, "--data", dataPath, "--allow-unpinned"]);
    expect(r.code).toBe(3);
    expect(r.last).toMatch(/categories 1-4 recount DIFFERS from the file \(1 counts\)/);
  });

  it("refuses a dataset the run did not use, an unpinned one without --allow-unpinned, and a summary file", () => {
    const other = tmp("run.json", result({ dataset: { sha256: "0".repeat(64) } }));
    expect(runCli("rescore.mjs", [other, "--data", dataPath, "--allow-unpinned"]).last).toMatch(/is not the dataset .* ran on/);
    const unpinned = runCli("rescore.mjs", [tmp("run.json", result()), "--data", dataPath]);
    expect(unpinned.code).toBe(1);
    expect(unpinned.last).toMatch(/is not the pinned file/);
    const summaryOnly = tmp("run.summary.json", { benchmark: "LoCoMo", summary: summarize(rows) });
    expect(runCli("rescore.mjs", [summaryOnly]).last).toMatch(/is not a LoCoMo result with per-question rows/);
    expect(existsSync(summaryOnly.replace(/\.json$/, ".rescore.json"))).toBe(false);
  });

  it("a result file that does not record its dataset's SHA-256 is warned about, and each row is still checked against the dataset", () => {
    const input = tmp("run.json", result({ dataset: {}, questions: [rows[0], { ...rows[1], adversarialAnswer: "a different trap" }] }));
    const r = runCli("rescore.mjs", [input, "--data", dataPath, "--allow-unpinned"]);
    expect(r.stderr).toMatch(/does not record the SHA-256 of the dataset/);
    // The only adversarial answer could not be scored, so the run says so and fails.
    expect(r.code).toBe(1);
    expect(r.last).toMatch(/attempted 1 adversarial answers .* and scored none/);
    const out = JSON.parse(readFileSync(input.replace(/\.json$/, ".rescore.json"), "utf8"));
    expect(out.adversarial.errors).toEqual([expect.objectContaining({ question_id: "locomo_0_qa1", error: expect.stringMatching(/trap is not the dataset's/) })]);
  });
});
