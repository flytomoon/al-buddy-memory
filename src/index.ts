/**
 * al-buddy-memory — portable, governed, model-agnostic memory for AI agents.
 *
 * Facts are invalidated (validTo), never overwritten; on a governed handle
 * erasure runs through policy and is audited; raw text is the source of truth
 * and immutable; embeddings are a
 * disposable, model-tagged cache; every fact and link exports to one documented
 * portable format. See docs/SPEC.md.
 */
export * from "./types/memory.js";
export { InMemoryStore } from "./in-memory-store.js";
export { SqliteMemoryStore, DEFAULT_DB_PATH, readRecordedScope } from "./sqlite-memory-store.js";
export type { SqliteMemoryStoreOptions } from "./sqlite-memory-store.js";
export { PostgresMemoryStore, poolExecutor } from "./postgres-memory-store.js";
export type { PostgresMemoryStoreOptions, PostgresQueryClient, QueryExecutor, StoreAccessEvent, StoreAuditSink } from "./postgres-memory-store.js";
export { ProjectMemory, projectDbPath, canonicalProjectDbPath, legacyProjectDbPath, DEFAULT_MEMORY_DIR } from "./project-memory.js";
export type { CaptureInput, ProjectMemoryOptions } from "./project-memory.js";
export { renderMemoryBlock } from "./memory-block.js";
export { exportMemoryMarkdown } from "./memory-export.js";
export { FakeEmbedder, LocalEmbedder, cosineSimilarity } from "./embedder.js";
export { WorkerEmbedder, type WorkerEmbedderOptions } from "./worker-embedder.js";
export type { Embedder } from "./embedder.js";
export { HybridRetriever, indexMissingEmbeddings, expandedQueries } from "./hybrid-retriever.js";
export { matchesFilter, matchesLabels } from "./query-filter.js";
export type { NodeFilter } from "./query-filter.js";
export type { HybridRetrieverOptions, RecallOptions } from "./hybrid-retriever.js";
export { FakeReranker, LocalReranker, MAX_WINDOWS, PASSAGE_CHARS, passageWindows, relevanceOfLogits, rerankTexts } from "./reranker.js";
export type { Reranker } from "./reranker.js";
export { analyzeQuery, inWindows, keywordsOf, WINDOW_SLACK_DAYS } from "./query-cues.js";
export type { QueryCues, TimeWindow } from "./query-cues.js";
export { exportPortable, importPortable, PORTABLE_FORMAT_VERSION } from "./memory-portability.js";
export type { PortableExport, PortableProject, ImportSummary } from "./memory-portability.js";
export { buildSourceProvenance, readSourceProvenance, knownOrigin, readOrigin, withOrigin } from "./provenance.js";
export type { SourceExchange, Origin } from "./provenance.js";
export { effectiveConfidence, lastTouched, compareRecency, learnedAt, DECAY_FLOOR } from "./decay.js";
export { PinnedBlocks, PINNED_TAG, PINNED_HEADER, DEFAULT_PINNED_BUDGET } from "./pinned.js";
export type { PinInput, PinnedBlock } from "./pinned.js";
export { consolidate, listConsolidations, quarantineOrigin, undoConsolidation } from "./consolidation.js";
export type { ConsolidateOptions, ConsolidationReport, ConsolidatedFact, ConsolidationRun, DerivedFact, QuarantineEntry, RawExcerpt, Retraction, UndoConsolidationReport } from "./consolidation.js";
export { DERIVED_FROM, derivedFromOf, dependentsOf } from "./derived.js";
export { DERIVED_KEY, isDerivedKey, recordDerivedKey } from "./derived-keys.js";
export type { DerivedKeyInput } from "./derived-keys.js";
export { EVIDENCE, evidenceOf, quoteHolds, verifyDerived, confirmTranscriptRetraction } from "./evidence.js";
export type { EvidenceQuote, VerifyReport, VerifyOptions, TranscriptContradiction } from "./evidence.js";
export { recordRecallHits, recallCount, RecallRecordingError } from "./access.js";
export { explainFact } from "./explain.js";
export { defineMentalModel, deleteMentalModel, getMentalModel, listMentalModels, mentalModelAsOf, mentalModelHistory, refreshMentalModels, isMentalModelNode, MENTAL_MODEL, MODEL_ANSWER, MENTAL_MODEL_TAG } from "./mental-models.js";
export type { AnswerVersion, MentalModel, MentalModelEvidence, MentalModelScope, ModelFact, ModelProposal, ModelRequest, RefreshOptions, RefreshReport, Staleness } from "./mental-models.js";
export { currentStates, isStateNode, recordState, stateHistory, stateKey, statesMentionedIn, supersedeState, STATE, STATE_TAG } from "./state.js";
export type { RecordStateInput, RecordStateResult, StateRecord, StateSubject } from "./state.js";
export type { EvidenceCheck, Explanation } from "./explain.js";
// The MCP server lives at "al-buddy-memory/mcp": it needs the optional `zod`
// and `@modelcontextprotocol/sdk`, and the core must import without them.
export { scoreConformance, formatReport, toConformanceInput, detectFormat, fromPortable, fromBlocks, fromRecords, proveRoundTrip } from "./conformance/index.js";
export type { ConformanceReport, ConformanceInput, ConformanceFact, Dimension, ExportFormat } from "./conformance/index.js";
export { govern, exportView, isRecentlyDeletedCapable, DELETION_REQUEST, inProcessLock, PolicyDenied, CORE_PURPOSES, MemoryAudit, JsonlAudit, ChainedAudit, StoreAudit, storeAudit, isAuditCapable, verifyAuditChain, verifyAuditLogs, verifyAuditTable, auditLogPath, personalDefaults, guardianMode, memoryLock, enterpriseAudit, looksSecret, verifyErasureReceipt, isSubjectErasureCapable, erasedIdHash, RECEIPT_OUTSIDE } from "./governance/index.js";
export type { GovernancePolicy, PolicyContext, Purpose, CorePurpose, GovernedKit, GovernedMethod, GovernedOperations, ReadBoundary, ActorAttribute, GovernOptions, LockProvider, AuditEvent, AuditSink, AuditCapable, AuditVerifiable, AuditVisitor, AuditChainResult, AuditLogsResult, AuditTableResult, ErasureSubject, NodePatch, RecentlyDeletedCapable, DeletedFact, ErasureSelector, ErasureReceipt, ReceiptCheck, SubjectErasureCapable } from "./governance/index.js";
export { expandHome } from "./home-path.js";
export { IMMUTABLE_NODE_FIELDS, assertRestorable } from "./immutable.js";
export { canonicalInstant } from "./instant.js";
export { assertVersion, buildSnapshotAsOf, isHistoryCapable, mutableState, nodeAsOf } from "./history.js";
export { checkBudgets, DEFAULT_BUDGETS, gaugeStore } from "./gauge.js";
export type { Breach, GaugeBudgets, GaugeResult } from "./gauge.js";
export { compareStores } from "./no-loss.js";
export type { NoLossReport } from "./no-loss.js";
