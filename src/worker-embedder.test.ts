import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { WorkerEmbedder } from "./worker-embedder.js";

// A stand-in for embed-worker.js speaking the same protocol. It burns CPU on
// purpose: the point is that the burn happens on ITS thread, not the caller's.
const FAKE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ id, texts }) => {
  if (texts.includes("crash")) process.exit(3);
  if (texts.includes("fail")) return parentPort.postMessage({ id, error: "no model here" });
  const until = Date.now() + 150; while (Date.now() < until) {}
  parentPort.postMessage({ id, vectors: texts.map((t) => [t.length, 1]) });
});`;

let dir: string;
let url: URL;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "abm-worker-"));
  writeFileSync(join(dir, "fake-worker.mjs"), FAKE);
  url = pathToFileURL(join(dir, "fake-worker.mjs"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("WorkerEmbedder — the model off the event loop", () => {
  it("returns the worker's vectors, and the caller's loop keeps running while it computes", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    const vectors = await e.embed(["ab", "abcd"]);
    clearInterval(timer);
    expect(vectors).toEqual([[2, 1], [4, 1]]);
    // 150 ms of work in the worker: an in-thread embedder would allow zero ticks.
    // How many more than zero depends on the machine's load (a loaded gate saw 4
    // of a nominal 30), so the test holds the line that tells the two apart.
    expect(ticks).toBeGreaterThan(0);
    await e.close();
  });

  it("carries the LocalEmbedder's model tag, so existing vectors stay valid", () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    expect([e.model, e.modelVersion, e.dimensions]).toEqual(["xenova/all-MiniLM-L6-v2", "1", 384]);
  });

  it("rejects with the worker's reason, and keeps serving later calls", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    await expect(e.embed(["fail"])).rejects.toThrow(/no model here/);
    expect(await e.embed(["x"])).toEqual([[1, 1]]);
    await e.close();
  });

  it("rejects what is pending when the worker dies, and refuses afterwards", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    await expect(e.embed(["crash"])).rejects.toThrow(/exited/);
    await expect(e.embed(["x"])).rejects.toThrow(/exited/);
  });

  it("refuses after close", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    await e.embed(["x"]);
    await e.close();
    await expect(e.embed(["x"])).rejects.toThrow(/closed/);
  });

  it("a second close() waits on the same exit, and a pending embed rejects", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    await e.embed(["x"]);
    const pending = e.embed(["y"]);
    const first = e.close();
    expect(e.close()).toBe(first);
    await first;
    await expect(pending).rejects.toThrow(/exited/);
    await expect(e.embed(["x"])).rejects.toThrow(/closed/);
  });

  it("close() before any embed resolves and refuses later embeds", async () => {
    const e = new WorkerEmbedder({ workerUrl: url });
    await e.close();
    await expect(e.embed(["x"])).rejects.toThrow(/closed/);
  });
});

// vitest's own handles keep its event loop alive, so a close() that leaves the
// loop empty only shows in a process with nothing else open: a script whose
// last line is `await e.close()` (2026-12-09: "Detected unsettled top-level
// await" in a ranking bench that abandoned an embed on its own timeout).
const CHILD = `
import { WorkerEmbedder } from "./worker-embedder.ts";
const [mode, workerPath] = process.argv.slice(2);
const e = new WorkerEmbedder({ workerUrl: new URL(workerPath) });
if (mode === "idle") await e.embed(["x"]);
else {
  // The caller gives up on its own timeout; the request stays pending in the worker.
  const p = e.embed([mode === "answer-in-flight" ? "late" : "never"]);
  p.catch(() => {});
  await Promise.race([p, new Promise((r) => setTimeout(r, 50))]);
  // answer-in-flight: the worker posts the abandoned answer while this thread is
  // busy, so it is still queued when close() starts and lands during terminate().
  if (mode === "answer-in-flight") { const until = Date.now() + 300; while (Date.now() < until) {} }
}
await e.close();
console.log("closed");
`;

// The real model's work is native (onnxruntime) and terminate() cannot cut it
// short; a native burn stands in for it, so the worker takes a while to stop.
const HOLD = `
import { pbkdf2Sync } from "node:crypto";
import { parentPort } from "node:worker_threads";
const burn = () => pbkdf2Sync("x", "salt", 2_000_000, 32, "sha512");
parentPort.on("message", ({ id, texts }) => {
  if (texts.includes("never")) return burn();
  if (texts.includes("late")) return setTimeout(() => { parentPort.postMessage({ id, vectors: [[1]] }); burn(); }, 100);
  parentPort.postMessage({ id, vectors: texts.map((t) => [t.length, 1]) });
  setTimeout(burn, 0);
});`;

describe("WorkerEmbedder.close() in a process with nothing else open", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  let rig: string;
  let child: string;
  let hold: string;
  beforeAll(async () => {
    rig = mkdtempSync(join(tmpdir(), "abm-worker-close-"));
    child = join(rig, "child.mjs");
    hold = pathToFileURL(join(rig, "hold-worker.mjs")).href;
    writeFileSync(join(rig, "hold-worker.mjs"), HOLD);
    await build({ stdin: { contents: CHILD, resolveDir: here, loader: "ts" }, bundle: true, format: "esm", platform: "node", target: "node20", outfile: child, logLevel: "silent" });
  });
  afterAll(() => rmSync(rig, { recursive: true, force: true }));

  // idle: the worker answered and was unref'd; abandoned: the request is still
  // running when close() starts; answer-in-flight: its answer arrives (and,
  // before the fix, unref'd the worker) while terminate() waits for the exit.
  for (const mode of ["idle", "abandoned", "answer-in-flight"]) {
    it(`settles the awaited close() (${mode})`, () => {
      for (let i = 0; i < 3; i += 1) {
        const run = spawnSync(process.execPath, [child, mode, hold], { encoding: "utf8", timeout: 20_000 });
        // Unfixed, this is status 13 and "Detected unsettled top-level await" on stderr.
        expect({ attempt: i, status: run.status, signal: run.signal, stdout: run.stdout.trim() }, run.stderr).toEqual({ attempt: i, status: 0, signal: null, stdout: "closed" });
      }
    });
  }
});
