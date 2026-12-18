/**
 * The native project backend.
 *
 * This module is a production entry on purpose, but it is not wired into the
 * daemon's default path. The plan forbids making an unaccepted native backend
 * the default, so nothing in the existing FilmCraft-backed flow imports this
 * file. It exists so the native chain has a real, reachable entry that the
 * boundary gate can account for, and so a later stage can adopt it explicitly
 * rather than by accident.
 *
 * Adopting it means importing this module from the daemon and choosing it for
 * a project by its persisted backend. Until then, a legacy project keeps
 * resolving to the legacy engine and a native project stays native.
 */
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

export {
  exportPortable,
  importPortable,
  verifyResources,
  PortablePackageSchema,
  type PortablePackage,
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
  RenderCache,
  cacheKey,
  CacheEntrySchema,
  type CacheEntry,
  type CacheKeyInput,
  type CacheStats,
} from "./cache.js";

export {
  analyseLegacy,
  type MigrationReport,
  type MigrationCategory,
  type ReportEntry,
} from "./legacy-report.js";

export {
  DELIVERY_FORMATS,
  FormatAccountSchema,
  maySwitch,
  accountFor,
  blockingFormats,
  alternativeFormats,
  type FormatAccount,
  type DeliverySupport,
} from "./delivery-formats.js";

export {
  planMigration,
  assertMigratable,
  canResume,
  MIGRATOR_VERSION,
  ObjectMappingSchema,
  type LegacyMigrationResult,
  type ObjectMapping,
} from "./legacy-migrate.js";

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

export {
  migrateLegacy,
  readSequence,
  compareWithEngine,
  frameOf,
  assetTicks,
  LEGACY_TICKS_PER_SECOND,
  type LegacySequence,
  type LegacyClip,
  type MigrateOptions,
  type MigrateResult,
} from "./legacy-execute.js";
