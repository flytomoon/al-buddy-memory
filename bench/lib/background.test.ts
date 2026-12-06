import { describe, expect, it, vi } from "vitest";

import { DEFAULT_NICE, backgroundSettings, runInBackground } from "./background.mjs";

describe("bench background settings", () => {
  it("defaults to 3 onnx threads and a lowered priority", () => {
    expect(backgroundSettings({})).toEqual({ onnxThreads: "3", nice: DEFAULT_NICE });
  });

  it("lets BENCH_ONNX_THREADS change the cap and AL_ONNX_THREADS win over it", () => {
    expect(backgroundSettings({ BENCH_ONNX_THREADS: "6" }).onnxThreads).toBe("6");
    expect(backgroundSettings({ BENCH_ONNX_THREADS: "6", AL_ONNX_THREADS: "2" }).onnxThreads).toBe("2");
  });

  it("sets AL_ONNX_THREADS and lowers its own priority", () => {
    const env: NodeJS.ProcessEnv = {};
    const lower = vi.fn();
    runInBackground(env, lower);
    expect(env.AL_ONNX_THREADS).toBe("3");
    expect(lower).toHaveBeenCalledWith(0, DEFAULT_NICE);
  });

  it("leaves priority alone with BENCH_NICE=0 and survives a refused setPriority", () => {
    const lower = vi.fn();
    runInBackground({ BENCH_NICE: "0" }, lower);
    expect(lower).not.toHaveBeenCalled();
    expect(() => runInBackground({}, () => { throw new Error("EACCES"); })).not.toThrow();
  });
});
