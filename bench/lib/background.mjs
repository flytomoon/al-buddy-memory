// Benchmarks are long background work on a shared machine: keep them polite.
// Imported first by the bench runners, so it runs before any model loads.
//
// - The local embedder and reranker cap onnxruntime at BENCH_ONNX_THREADS
//   threads (default 3) through the library's AL_ONNX_THREADS. An explicit
//   AL_ONNX_THREADS still wins.
// - The process lowers its own scheduling priority (nice 10 by default,
//   BENCH_NICE to change it, BENCH_NICE=0 to leave it).
import { setPriority } from "node:os";

export const DEFAULT_ONNX_THREADS = 3;
export const DEFAULT_NICE = 10;

/** The settings a bench run applies to itself, from its environment. */
export function backgroundSettings(env = process.env) {
  const threads = env.AL_ONNX_THREADS ?? env.BENCH_ONNX_THREADS ?? String(DEFAULT_ONNX_THREADS);
  const nice = Number(env.BENCH_NICE ?? DEFAULT_NICE);
  return { onnxThreads: threads, nice: Number.isInteger(nice) && nice >= 0 && nice <= 19 ? nice : DEFAULT_NICE };
}

export function runInBackground(env = process.env, lowerPriority = setPriority) {
  const settings = backgroundSettings(env);
  env.AL_ONNX_THREADS = settings.onnxThreads;
  if (settings.nice > 0) {
    try {
      lowerPriority(0, settings.nice);
    } catch {
      // Not permitted here (some sandboxes): the thread cap still applies.
    }
  }
  return settings;
}

// Applied on import by every runner; tests import it for the functions only.
if (!process.env.VITEST) runInBackground();
