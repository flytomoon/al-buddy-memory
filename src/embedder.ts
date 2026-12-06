/**
 * Embeddings for semantic recall — LOCAL-FIRST and free.
 *
 * Per the memory architecture decision, embeddings are a disposable,
 * model-tagged cache over raw text (the source of truth). The default
 * embedder runs entirely on-device via transformers.js — no API key, no
 * per-call cost, no data leaving the machine. Upgrading models later is a
 * re-index, not a migration.
 */

import { onnxSessionOptions } from "./onnx-threads.js";

export interface Embedder {
  /** Model tag stored with every vector (e.g. "xenova/all-MiniLM-L6-v2"). */
  readonly model: string;
  /**
   * The identity of the VECTOR SPACE, not a changelog entry.
   *
   * `(model, modelVersion, dimensions)` is what the library treats as "these
   * vectors are comparable": the retriever compares nothing tagged otherwise,
   * and `indexMissingEmbeddings` re-embeds it. So change this string whenever
   * anything that moves the vectors changes — new weights under the same name,
   * a different dtype or quantisation, different pooling or normalisation. A
   * provider that ships new weights under an unchanged name and version is the
   * one case this library cannot detect: the vectors stay silently stale until
   * someone says so here. (Raw text is the source of truth either way — the
   * repair is a re-index, never a data loss.)
   */
  readonly modelVersion: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** Cosine similarity of two equal-length vectors ([-1, 1]; 1 = same direction). */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** Deterministic test embedder — vector comes from an injected function. */
export class FakeEmbedder implements Embedder {
  constructor(
    readonly model: string,
    readonly dimensions: number,
    private readonly vectorize: (text: string) => number[],
    /** Same name, new space: pass a different version to model an upgrade. */
    readonly modelVersion: string = "test",
  ) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.vectorize(t));
  }
}

/**
 * On-device embedder via transformers.js (all-MiniLM-L6-v2, 384 dims).
 * The model (about 90 MB at fp32) downloads once from the Hugging Face hub on
 * first use, then runs offline. Loaded lazily so importing this module costs
 * nothing.
 *
 * Where the model is kept: transformers.js's default is a `.cache` folder
 * INSIDE its own package, which under `npx` is a throwaway install directory —
 * every new version of this package downloaded the model again. Pass
 * `cacheDir` to keep it somewhere stable; the shipped servers use
 * `~/.al-buddy-memory/models`.
 */
export class LocalEmbedder implements Embedder {
  readonly model = "xenova/all-MiniLM-L6-v2";
  readonly modelVersion = "1";
  readonly dimensions = 384;
  readonly cacheDir: string | undefined;

  private pipelinePromise: Promise<FeatureExtractor> | undefined;

  constructor(options: { cacheDir?: string } = {}) {
    this.cacheDir = options.cacheDir;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const extract = await this.loadPipeline();
    const output = await extract(texts, { pooling: "mean", normalize: true });
    // Output tensor is (texts.length x dims) — tolist() gives number[][].
    return output.tolist();
  }

  private loadPipeline(): Promise<FeatureExtractor> {
    this.pipelinePromise ??= loadFeatureExtractor(this.cacheDir);
    return this.pipelinePromise;
  }
}

/** The transformers.js pipeline behind {@link LocalEmbedder} (and the worker the shipped servers run it in). */
export type FeatureExtractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

/** Load all-MiniLM-L6-v2 through transformers.js, keeping the model in `cacheDir` when given. */
export async function loadFeatureExtractor(cacheDir?: string): Promise<FeatureExtractor> {
  const { pipeline, env } = await import("@huggingface/transformers");
  if (cacheDir) env.cacheDir = cacheDir;
  return (await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
    ...onnxSessionOptions(),
    dtype: "fp32",
  })) as unknown as FeatureExtractor;
}
