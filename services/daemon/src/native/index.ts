/** Native project, media, candidate and delivery services. */
export { NativeProjectService } from "./service.js";
export { NativeProjectStore } from "./project-store.js";
export { SnapshotStore } from "./snapshot-store.js";
export { WriterLease } from "./writer-lease.js";
export type {
  NativeProject,
  NativeBranch,
  NativeRevision,
  NativeProjectView,
  BatchResult,
  IdempotencyRecord,
} from "./project-store.js";
export type { StoredSnapshot } from "./snapshot-store.js";

// `.ave` snapshot-schema upgrades only; this is not a legacy-project migration.
export {
  migrate,
  canMigrate,
  verifySteps,
  declaredVersion,
  readableVersions,
  migrationSteps,
  ManifestEntrySchema,
  type MigrationStep,
  type MigrationResult,
  type StepRegistry,
  type ManifestEntry,
} from "./migrate.js";

// Internal, bounded-stream `.ave` format library only. The v4 client project-copy
// workflow is retired: there is deliberately no whole-file buffering or copy RPC.
export {
  exportPortable,
  importPortable,
  verifyResources,
  PortablePackageSchema,
  PortableResourceSchema,
  type PortablePackage,
  type PortableResource,
  type PortableExportOptions,
  type PortableImportOptions,
  type ImportReport,
} from "./portable.js";

export {
  registerMedia,
  describeMedia,
  verifyNativeMedia,
  presentationIndex,
  type NativeAsset,
  type RegisterOptions,
} from "./media-entry.js";

export {
  executePlan,
  RENDER_LIMITS,
  type ExecuteOptions,
  type ExecuteResult,
} from "./execute.js";

export { Staging } from "./staging.js";

export {
  deliver,
  verifyOutput,
  assertApproved,
  approvalDigest,
  subjectOf,
  expectedOf,
  compareTiming,
  ApprovalSchema,
  type Approval,
  type ApprovalSubject,
  type DeliverOptions,
  type Delivery,
  type ConsistencyReport,
} from "./deliver.js";

export {
  CandidateStore,
  staleReport,
  CandidateSchema,
  type Candidate,
  type StaleReport,
  type ObjectReader,
} from "./candidates.js";

export {
  replay,
  batchesOf,
  type ReplayInput,
  type ReplayResult,
  type ReplayStep,
} from "./replay.js";

export { CandidateOperationsSchema } from "./candidates.js";

export {
  makeCursor,
  assertCursor,
  paginate,
  objectsOf,
  protectionsOf,
  TurnContextSchema,
  CursorSchema,
  type TurnContext,
  type Cursor,
  type Page,
  type Protection,
  type ManualChange,
  type OpenNote,
  type Budget,
} from "./context.js";

export {
  Scheduler,
  SCHEDULER_LIMITS,
  type Priority,
  type TaskOptions,
} from "./scheduler.js";

export {
  probeCapabilities,
  assertSupported,
  isReadOnly,
  EditRequestSchema,
  type Capabilities,
  type EditRequest,
  type Bounds,
  type PixelweaveOperation,
} from "./pixelweave.js";

export {
  runJob,
  verifyRegions,
  type JobOptions,
  type JobResult,
  type DraftResult,
  type CommitResult,
  type CandidateReport,
} from "./pixelweave-job.js";

export {
  callPixelweaveTool,
  PIXELWEAVE_MCP_TOOLS,
  type PixelweaveMcpTool,
  type McpCallOptions,
} from "./pixelweave-mcp.js";

export {
  runPixelweaveMediaTool,
  type PixelweaveMediaTool,
  type MediaToolOptions,
} from "./pixelweave-media.js";

export {
  runPixelweaveObservation,
  type ObserveJobOptions,
} from "./pixelweave-observe.js";

export {
  RenderCache,
  cacheKey,
  CacheEntrySchema,
  type CacheEntry,
  type CacheKeyInput,
  type CacheStats,
} from "./cache.js";




export {
  writeOtio,
  writeEdl,
  verifyInterchange,
  coveredFrames,
  type InterchangeResult,
} from "./interchange.js";

export {
  runIsolated,
  isolationAvailable,
  type Isolation,
  type IsolatedOptions,
} from "./isolated.js";
