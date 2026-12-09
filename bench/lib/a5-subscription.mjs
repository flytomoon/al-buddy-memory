import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { BenchmarkStopError } from "../longmemeval/answerers.mjs";
import { mainCheckout } from "./run-info.mjs";

export const alBuddyRepo = () => resolve(process.env.A5_AL_BUDDY_DIR ?? join(mainCheckout(), "..", "al-buddy-paperclip"));
export const stewardModule = (path) => import(pathToFileURL(join(alBuddyRepo(), "packages/core/dist", path)));

/** Use the steward's live readings and admission floor before each subscription call. */
export async function subscriptionGate() {
  const [usage, limits, lanes, quiet] = await Promise.all([
    stewardModule("claude-usage.js"),
    stewardModule("steward/decide.js"),
    stewardModule("steward/lanes.js"),
    stewardModule("steward/quiet-hours.js"),
  ]);
  const stateDir = process.env.AL_BUDDY_STATE_DIR ?? join(homedir(), ".al-buddy");
  return (now = new Date()) => {
    if (!quiet.isQuietHours(now)) throw new BenchmarkStopError(quiet.waitsForQuietHours);
    const reading = usage.readClaudeUsage(join(stateDir, "claude-usage.json"), now);
    const laneHolds = lanes.readStewardLaneHolds(stateDir, now);
    const hold = limits.claudeHardHold({ now, usage: reading, laneHolds });
    if (hold) throw new BenchmarkStopError(hold.reason);
    // No live five-hour window means nothing has run since the last reset: 0% used, the same reading the steward
    // takes (decide.ts stewardBudget, `sessionPct ?? 0`). Stopping here stopped every 1 AM run before its first call.
    const budget = limits.stewardBudget(reading, now);
    const floor = limits.minHeadroomFor(budget.hoursToReset);
    if (budget.headroomPct < floor) {
      throw new BenchmarkStopError(`Steward headroom is ${budget.headroomPct} points, below its ${floor}-point floor`);
    }
  };
}

export async function a5ClaudeOptions(args) {
  if (!args.a5) return undefined;
  if (args.answerer !== "claude" || args.judge !== "claude" || args["answer-model"] !== args["judge-model"] ||
      !/^claude-[a-z]+-\d+(?:-\d+)+$/.test(args["answer-model"])) {
    throw new Error("--a5 requires the same exact Claude model id for both subscription roles");
  }
  const check = await subscriptionGate();
  check();
  return { beforeCall: () => check(), exactModel: true, retries: 0 };
}
