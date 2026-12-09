import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The gate reads the steward's built modules; stand them in so the test needs no al-buddy checkout.
const dir = mkdtempSync(join(tmpdir(), "a5-gate-"));
const dist = join(dir, "al-buddy-paperclip", "packages", "core", "dist");
mkdirSync(join(dist, "steward"), { recursive: true });
writeFileSync(join(dist, "claude-usage.js"), "export const readClaudeUsage = () => globalThis.__a5Reading;\n");
writeFileSync(join(dist, "steward", "decide.js"), [
  "export const claudeHardHold = () => null;",
  "export const stewardBudget = (r) => ({ headroomPct: 100 - (r.sessionPct ?? 0), hoursToReset: 5 });",
  "export const minHeadroomFor = () => 10;",
].join("\n"));
writeFileSync(join(dist, "steward", "lanes.js"), "export const readStewardLaneHolds = () => [];\n");
writeFileSync(join(dist, "steward", "quiet-hours.js"), "export const isQuietHours = () => true;\nexport const waitsForQuietHours = 'waits';\n");

describe("A5 subscription gate", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("lets the first call of the night through when no five-hour window is open yet", async () => {
    vi.stubEnv("A5_AL_BUDDY_DIR", join(dir, "al-buddy-paperclip"));
    vi.stubEnv("AL_BUDDY_STATE_DIR", dir);
    (globalThis as { __a5Reading?: unknown }).__a5Reading = { sessionPct: null };
    const { subscriptionGate } = await import("./lib/a5-subscription.mjs");
    const check = await subscriptionGate();
    expect(() => check()).not.toThrow();
  });

  it("still stops when headroom is below the floor", async () => {
    vi.stubEnv("A5_AL_BUDDY_DIR", join(dir, "al-buddy-paperclip"));
    vi.stubEnv("AL_BUDDY_STATE_DIR", dir);
    (globalThis as { __a5Reading?: unknown }).__a5Reading = { sessionPct: 95 };
    const { subscriptionGate } = await import("./lib/a5-subscription.mjs");
    const check = await subscriptionGate();
    expect(() => check()).toThrow(/below its 10-point floor/);
  });
});
