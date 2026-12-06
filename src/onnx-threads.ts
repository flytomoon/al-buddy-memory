/**
 * Optional ONNX Runtime thread cap for the local embedder and reranker.
 *
 * By default onnxruntime sizes its pool to the machine (every core). A long
 * benchmark on a shared Mac then holds most of the CPU for hours. Setting
 * `AL_ONNX_THREADS` to a positive integer caps the intra-op pool at that many
 * threads and runs ops one at a time across the graph. Unset or invalid, the
 * library keeps onnxruntime's own default.
 */
export interface OnnxSessionOptions {
  session_options?: { intraOpNumThreads: number; interOpNumThreads: number };
}

export function onnxSessionOptions(env: NodeJS.ProcessEnv = process.env): OnnxSessionOptions {
  const raw = env["AL_ONNX_THREADS"]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return {};
  const threads = Number(raw);
  if (!Number.isSafeInteger(threads) || threads < 1) return {};
  return { session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 } };
}
