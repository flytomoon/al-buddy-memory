import { describe, expect, it } from "vitest";
import { summarizeLmeSets, validateArm } from "./a5-baseline.mjs";

const model = "claude-test-1-2";

describe("A5 result validation", () => {
  it("validates the reported reader and judge independently and requires every row", () => {
    const row = { question_id: "one", hypothesis: "answer", answerModels: [model], label: true, judgeModels: [model] };
    const result = {
      commit: "head", dirty: false, settings: { protocol: "A5" }, dataset: { verifiedAgainstManifest: true }, summary: { errors: 0 },
      answerer: { requestedModel: model }, judge: { requestedModel: model }, questions: [row],
    };
    const plan = { name: "lme-baseline", bench: "longmemeval", questions: 1, calls: 2 };
    const pin = { commit: "head", model };
    expect(validateArm(result, plan, pin)).toEqual({ attempted: 1, succeeded: 1, successfulModelCalls: 2 });
    expect(() => validateArm({ ...result, questions: [] }, plan, pin)).toThrow(/complete A5/);
    expect(() => validateArm({ ...result, dirty: true }, plan, pin)).toThrow(/complete A5/);
    expect(() => validateArm({ ...result, questions: [{ ...row, judgeModels: ["other"] }] }, plan, pin)).toThrow(/reported other/);
  });

  it("keeps a sound category-5 score without accepting a Claude verdict in its place", () => {
    const row = { question_id: "trap", hypothesis: "answer", answerModels: [model], adversarial: true, adversarialCorrect: false };
    const result = {
      commit: "head", dirty: false, settings: { arm: "no-memory", protocol: "A5" },
      dataset: { verifiedAgainstManifest: true }, auditKey: { verifiedAgainstManifest: true }, summary: { errors: 0 },
      answerer: { requestedModel: model }, judge: { requestedModel: model }, questions: [row],
      fullRun: true, abstentionJudge: null,
    };
    const plan = { name: "locomo-no-memory", bench: "locomo", flags: ["--arm", "no-memory"], questions: 1, calls: 1 };
    expect(validateArm(result, plan, { commit: "head", model }).successfulModelCalls).toBe(1);
    expect(() => validateArm({ ...result, questions: [{ ...row, judgeModels: [model] }] }, plan, { commit: "head", model })).toThrow(/category-5/);
  });

  it("reports per-type retrieval and correctness on disjoint 100/400 sets", () => {
    const questions = Array.from({ length: 500 }, (_, i) => ({
      question_id: String(i), question_type: "multi-session", label: i >= 100, cues: { aggregation: true },
      retrieval: {
        metrics: { session: { "recall_any@5": i < 100 ? 0 : 1 }, turn: {} },
        shown: { all: i >= 100 ? 1 : 0, found: i >= 100 ? 1 : 0, evidence: 1, rounds: 1 },
      },
    }));
    const slice = { datasetSha256: "dataset", questionIds: questions.slice(0, 100).map((row) => row.question_id) };
    const result = { dataset: { sha256: "dataset" }, questions };
    const { dev, report } = summarizeLmeSets(result, slice);
    expect(dev.questionIds).toHaveLength(100);
    expect(report.questionIds).toHaveLength(400);
    expect(dev.qa.overallAccuracy).toBe(0);
    expect(dev.misses).toHaveLength(100);
    expect(report.qa.overallAccuracy).toBe(1);
    expect(report.byType["multi-session"].session["recall_any@5"]).toBe(1);
    expect(() => summarizeLmeSets(result, { ...slice, datasetSha256: "other" })).toThrow(/does not match/);
  });
});
