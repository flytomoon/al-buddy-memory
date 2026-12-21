import { DERIVED_FROM, derivedFromOf } from "./derived.js";
import { EVIDENCE, evidenceOf, evidenceProblem } from "./evidence.js";
import type { MemoryNode, MemoryStore } from "./types/memory.js";

/** A retrieval-only node whose text supplies alternate search terms for its raw source. */
export const DERIVED_KEY = "derivedKey";

export interface DerivedKeyInput {
  sourceNodeId: string;
  text: string;
  quote: string;
}

export function isDerivedKey(node: Pick<MemoryNode, "contextualMetadata">): boolean {
  return node.contextualMetadata[DERIVED_KEY] === true;
}

function isRawSource(node: MemoryNode): boolean {
  return node.provenance !== "AIInferred" && !isDerivedKey(node) && derivedFromOf(node).length === 0;
}

/**
 * Store a caller-supplied search key. The ordinary store indexes its text and
 * the derived-source cascade manages its lifetime. No judgement or embedding
 * is needed to record it.
 */
export async function recordDerivedKey(store: MemoryStore, input: DerivedKeyInput): Promise<MemoryNode> {
  const text = input.text.trim();
  if (!text) throw new Error("recordDerivedKey: text must not be empty");
  if (typeof input.quote !== "string" || !input.quote.trim()) throw new Error("recordDerivedKey: quote must not be empty");
  const source = await store.getNode(input.sourceNodeId);
  if (!source || !isRawSource(source)) throw new Error("recordDerivedKey: source must be an available raw node");
  const sources = [source.nodeId];
  const evidence = [{ nodeId: source.nodeId, quote: input.quote }];
  const problem = evidenceProblem(sources, evidence, () => source.content.text);
  if (problem !== null) throw new Error(`recordDerivedKey: ${problem}`);

  // Carry the source's labels (including scope tags), without copying
  // structured metadata such as state definitions or verification commands.
  const labels = Object.fromEntries(Object.entries(source.contextualMetadata).filter(([, value]) =>
    typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string")),
  ));
  return store.addNode({
    provenance: "AIInferred",
    encryptionKeyRef: source.encryptionKeyRef,
    memoryType: source.memoryType,
    privacyClassification: source.privacyClassification,
    retentionTier: source.retentionTier,
    content: { text },
    contextualMetadata: {
      ...labels,
      ...(source.contextualMetadata["untrustedSources"] !== undefined
        ? { untrustedSources: source.contextualMetadata["untrustedSources"] }
        : {}),
      [DERIVED_KEY]: true,
      [DERIVED_FROM]: sources,
      [EVIDENCE]: evidence,
    },
    validFrom: source.validFrom,
    validTo: source.validTo,
    confidenceWeight: source.confidenceWeight,
    decayRate: source.decayRate,
  });
}

/** Resolve an indexed key through the same store that supplied the hit.
 * Recheck its evidence since imports can introduce dangling or malformed keys.
 */
export async function rawSourceForKey(store: MemoryStore, key: MemoryNode): Promise<MemoryNode | undefined> {
  const sources = derivedFromOf(key);
  if (!isDerivedKey(key) || sources.length !== 1) return undefined;
  const source = await store.getNode(sources[0]!);
  if (!source || !isRawSource(source)) return undefined;
  if (evidenceProblem(sources, evidenceOf(key), () => source.content.text) !== null) return undefined;
  return source;
}
