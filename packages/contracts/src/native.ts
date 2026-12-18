/**
 * Native project protocol payloads.
 *
 * These describe the `.ave` backend: a project, its revisions, its candidates
 * and the difference between two versions. They are separate from the legacy
 * payloads on purpose, so a native operation can never be expressed as a
 * legacy command string.
 *
 * Nothing here is reachable from protocol version 2. The native methods live
 * in version 3, and an old client keeps talking version 2 and never sees a
 * payload it cannot parse.
 */
import { z } from "zod";

/**
 * A half-open `[start, end)` interval over frames or source ticks.
 *
 * The contract rejects an empty or inverted interval itself, so an illegal
 * range never reaches the engine.
 */
const halfOpen = z
  .tuple([z.int().nonnegative(), z.int().nonnegative()])
  .refine(([start, end]) => end > start, "必须是非空的左闭右开区间");

/** A positive fraction written as `[numerator, denominator]`. Not an interval. */
const ratio = z.tuple([z.int().positive(), z.int().positive()]);

export const NativeOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("clip.place"),
    assetId: z.string().min(1).max(128),
    sourcePts: halfOpen,
    atFrame: z.int().nonnegative(),
    trackId: z.string().min(1).max(128).optional(),
    clipId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    op: z.literal("clip.trim"),
    clipId: z.string().min(1).max(128),
    sourcePts: halfOpen,
    frames: halfOpen,
  }),
  z.strictObject({
    op: z.literal("clip.split"),
    clipId: z.string().min(1).max(128),
    atSourcePts: z.int().nonnegative(),
    headClipId: z.string().min(1).max(128).optional(),
    tailClipId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    op: z.literal("clip.move"),
    clipId: z.string().min(1).max(128),
    frames: halfOpen,
  }),
  z.strictObject({ op: z.literal("clip.delete"), clipId: z.string().min(1).max(128) }),
  z.strictObject({
    op: z.literal("clip.rippleDelete"),
    clipId: z.string().min(1).max(128),
    frames: halfOpen,
  }),
  z.strictObject({
    op: z.literal("clip.retime"),
    clipId: z.string().min(1).max(128),
    speed: ratio.optional(),
    reverse: z.boolean().optional(),
    frames: halfOpen,
  }),
  z.strictObject({
    op: z.literal("clip.transform"),
    clipId: z.string().min(1).max(128),
    scale: ratio.optional(),
    opacity: ratio.optional(),
  }),
  z.strictObject({
    op: z.literal("caption.add"),
    cueId: z.string().min(1).max(128).optional(),
    trackId: z.string().min(1).max(128).optional(),
    frames: halfOpen,
    text: z.string().min(1).max(4096),
    fontId: z.string().min(1).max(128),
  }),
  z.strictObject({
    op: z.literal("caption.move"),
    cueId: z.string().min(1).max(128),
    frames: halfOpen,
  }),
  z.strictObject({
    op: z.literal("caption.edit"),
    cueId: z.string().min(1).max(128),
    text: z.string().min(1).max(4096),
  }),
  z.strictObject({
    op: z.literal("layer.transform"),
    layerId: z.string().min(1).max(128),
    opacity: ratio.optional(),
    anchor: ratio.optional(),
  }),
  z.strictObject({
    op: z.literal("audio.gain"),
    clipId: z.string().min(1).max(128),
    gain: ratio,
  }),
]);

export type NativeOperation = z.infer<typeof NativeOperationSchema>;

const interval = halfOpen;

export const NativeDiffEntrySchema = z.strictObject({
  type: z.enum(["add", "remove", "modify"]),
  kind: z.enum(["clip", "caption", "layer", "marker", "track"]),
  id: z.string().min(1).max(128),
  trackId: z.string().min(1).max(128),
});

export const NativeAffectedRangeSchema = z.strictObject({
  start: z.string().regex(/^-?(?:0|[1-9]\d*)$/),
  end: z.string().regex(/^-?(?:0|[1-9]\d*)$/),
  reason: z.string().max(512),
});

export const NativeRevisionSchema = z.strictObject({
  id: z.uuid(),
  parent: z.uuid().nullable(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  label: z.string().max(180),
  createdAt: z.int(),
  actor: z.enum(["owner", "operator", "pi"]),
});

export const NativeBranchSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(180),
  head: z.uuid(),
  fork: z.uuid().nullable(),
});

export const NativeProjectSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(180),
  version: z.int().positive(),
  activeBranch: z.uuid(),
  branches: z.array(NativeBranchSchema).max(4096),
  revision: NativeRevisionSchema,
  canUndo: z.boolean(),
  canRedo: z.boolean(),
});

export const NativeCandidateSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(180),
  baseRevision: z.uuid(),
  head: z.uuid(),
  version: z.int().positive(),
  status: z.enum(["open", "adopted", "discarded"]),
  adoptedAs: z.uuid().nullable(),
});

export const NativeStaleReportSchema = z.strictObject({
  stale: z.boolean(),
  baseRevision: z.uuid(),
  workingRevision: z.uuid(),
  workingChanges: z.array(z.strictObject({ id: z.string(), frames: interval })).max(65536),
  candidateChanges: z.array(z.strictObject({ id: z.string(), frames: interval })).max(65536),
  conflicts: z.array(z.string()).max(65536),
});

export const NativeEditResultSchema = z.strictObject({
  project: NativeProjectSchema,
  diff: z.array(NativeDiffEntrySchema).max(65536),
  affected: z.array(NativeAffectedRangeSchema).max(65536),
  created: z.array(z.string()).max(65536),
  replayed: z.boolean(),
});

export const NativeEditRequestSchema = z.strictObject({
  project: z.uuid(),
  branch: z.uuid().optional(),
  requestId: z.string().min(1).max(128),
  baseRevision: z.uuid(),
  expectedVersion: z.int().positive(),
  label: z.string().min(1).max(180).optional(),
  operations: z.array(NativeOperationSchema).min(1).max(4096),
});

export const NativeCandidateEditRequestSchema = z.strictObject({
  project: z.uuid(),
  candidate: z.uuid(),
  requestId: z.string().min(1).max(128),
  expectedVersion: z.int().positive(),
  label: z.string().min(1).max(180).optional(),
  operations: z.array(NativeOperationSchema).min(1).max(4096),
});

export const NativeCreateProjectSchema = z.strictObject({
  name: z.string().trim().min(1).max(180),
  /** The snapshot as JSON text, so its bytes survive transport unchanged. */
  snapshot: z.string().min(1).max(64 * 1024 * 1024),
});

export const NativeVersionRefSchema = z.strictObject({
  project: z.uuid(),
  version: z.int().positive(),
});

export const NativeCandidateRefSchema = z.strictObject({
  project: z.uuid(),
  candidate: z.uuid(),
});

export type NativeDiffEntry = z.infer<typeof NativeDiffEntrySchema>;
export type NativeAffectedRange = z.infer<typeof NativeAffectedRangeSchema>;
export type NativeRevision = z.infer<typeof NativeRevisionSchema>;
export type NativeBranch = z.infer<typeof NativeBranchSchema>;
export type NativeProject = z.infer<typeof NativeProjectSchema>;
export type NativeCandidate = z.infer<typeof NativeCandidateSchema>;
export type NativeStaleReport = z.infer<typeof NativeStaleReportSchema>;
export type NativeEditResult = z.infer<typeof NativeEditResultSchema>;
export type NativeEditRequest = z.infer<typeof NativeEditRequestSchema>;
export type NativeCandidateEditRequest = z.infer<typeof NativeCandidateEditRequestSchema>;
export type NativeCreateProject = z.infer<typeof NativeCreateProjectSchema>;
export type NativeVersionRef = z.infer<typeof NativeVersionRefSchema>;
export type NativeCandidateRef = z.infer<typeof NativeCandidateRefSchema>;

/** What an export produces. Only the specifications that were verified. */
export const NativeExportFormatSchema = z.enum(["h264", "png", "lossless"]);
export type NativeExportFormat = z.infer<typeof NativeExportFormatSchema>;

export const NativeExportRequestSchema = z.strictObject({
  project: z.uuid(),
  revision: z.uuid(),
  /** The range to render. Omitted means the whole program. */
  range: z.tuple([z.int().nonnegative(), z.int().positive()]).optional(),
  format: NativeExportFormatSchema,
  /** H.264 quality, when the format takes one. */
  quality: z.int().min(0).max(100).optional(),
  /** Whether visible captions are drawn into the picture. */
  burnCaptions: z.boolean().optional(),
});

export const NativeExportPendingSchema = z.strictObject({
  /** The digest an approval must carry. */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  /** What the approver is being asked to approve. */
  summary: z.string().min(1).max(2048),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
  frames: z.tuple([z.int().nonnegative(), z.int().positive()]),
  expiresAt: z.int().positive(),
});

export const NativeExportResultSchema = z.strictObject({
  blob: z.strictObject({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
    mediaType: z.string().min(1).max(128),
  }),
  qa: z.looseObject({
    decodedFrames: z.int().nonnegative(),
    video: z.boolean(),
    audio: z.boolean(),
    duration: z.number().nonnegative(),
  }),
});

export const NativeExportApproveSchema = z.strictObject({
  project: z.uuid(),
  /** The digest the approval was granted against. */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  allow: z.boolean(),
});

export const NativeInterchangeFormatSchema = z.enum(["otio", "edl", "csv", "srt", "vtt"]);

export const NativeInterchangeRequestSchema = z.strictObject({
  project: z.uuid(),
  revision: z.uuid(),
  format: NativeInterchangeFormatSchema,
  /** A caption export may cover part of the program; times are relative to it. */
  range: z.tuple([z.int().nonnegative(), z.int().positive()]).optional(),
});

export const NativeInterchangeResultSchema = z.strictObject({
  format: NativeInterchangeFormatSchema,
  mediaType: z.string().min(1).max(128),
  /** The document itself. It identifies media by content hash, never by path. */
  text: z.string().min(1).max(64 * 1024 * 1024),
  clips: z.int().nonnegative(),
});

/**
 * A legacy project the migration reads.
 *
 * The migration is addressed by the legacy project's own identifiers, never by
 * a filesystem path: a caller cannot name a file for the daemon to open. The
 * daemon resolves these to the revision it already holds.
 */
export const NativeMigrationRefSchema = z.strictObject({
  /** The legacy project, as the version 2 surface knows it. */
  project: z.uuid(),
  /** The legacy revision to migrate. Omitted means the active branch head. */
  revision: z.uuid().optional(),
});

export const NativeMigrationCategorySchema = z.enum(["exact", "needs_choice", "unsupported"]);

export const NativeMigrationEntrySchema = z.strictObject({
  /** What this is about, in the legacy project's own terms. */
  subject: z.string().min(1).max(512),
  kind: z.enum(["media", "clip", "effect", "caption", "transition", "precision", "reference"]),
  category: NativeMigrationCategorySchema,
  reason: z.string().min(1).max(2048),
  /** What the user would have to decide, when a decision is needed. */
  decision: z.string().min(1).max(2048).optional(),
});

export const NativeMigrationReportSchema = z.strictObject({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  schemaVersion: z.int().positive(),
  generator: z.string().min(1).max(256),
  /** True when every entry can be carried across without a decision. */
  lossless: z.boolean(),
  counts: z.strictObject({
    exact: z.int().nonnegative(),
    needsChoice: z.int().nonnegative(),
    unsupported: z.int().nonnegative(),
  }),
  entries: z.array(NativeMigrationEntrySchema).max(1_000_000),
});

/**
 * A clip the user had rendered in the legacy environment.
 *
 * The plan allows an effect that cannot be converted losslessly to be rendered
 * in the old environment into media that carries its original source. The
 * rendering happens there and is the user's decision; what the migration does is
 * place the result and record what became uneditable.
 */
export const NativePrerenderedClipSchema = z.strictObject({
  /** The legacy clip this stands in for. */
  legacyClip: z.int().positive(),
  /** The report subject this decision answers, exactly as the report named it. */
  subject: z.string().min(1).max(512),
  /** The registered asset that shows the rendered result. */
  assetId: z.string().min(1).max(128),
  /** Source interval in the asset's own time base. */
  sourcePts: z.tuple([z.int().nonnegative(), z.int().positive()]),
  /** Output interval in sequence frames. */
  frames: z.tuple([z.int().nonnegative(), z.int().positive()]),
  /** What was lost, in the user's terms. */
  lostEditability: z.string().min(1).max(2048),
});

export const NativeMigrationExecuteSchema = NativeMigrationRefSchema.extend({
  /** The name the migrated project gets. */
  name: z.string().trim().min(1).max(180).regex(/^[^\u0000-\u001f]+$/),
  /** The clips the user had rendered in the legacy environment. */
  prerendered: z.array(NativePrerenderedClipSchema).max(65536).optional(),
});

export const NativeMigrationResultSchema = z.strictObject({
  /** The native project the migration produced. */
  project: NativeProjectSchema,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  migratorVersion: z.string().min(1).max(64),
  /** Frames the legacy project had, and frames the native one has. */
  legacyFrames: z.int().nonnegative(),
  nativeFrames: z.int().nonnegative(),
  /** Cut positions on each side, for the comparison the plan requires. */
  legacyCuts: z.array(z.int().nonnegative()).max(65536),
  nativeCuts: z.array(z.int().nonnegative()).max(65536),
  /** Audio length on each side, in samples at the sequence's own rate. */
  legacySamples: z.int().nonnegative(),
  nativeSamples: z.int().nonnegative(),
  /** How many objects the migration looked at, and how many it carried. */
  mapped: z.int().nonnegative(),
  /** True when an earlier run of the same migration already produced this project. */
  resumed: z.boolean(),
  /** The backup taken before the migration, so an older application can still open the legacy project. */
  backup: z.strictObject({
    directory: z.string().min(1).max(4096),
    media: z.int().nonnegative(),
  }),
  /** What each prerendered clip can no longer do. */
  lostEditability: z.array(z.strictObject({
    subject: z.string().min(1).max(512),
    lost: z.string().min(1).max(2048),
  })).max(65536),
});

/**
 * The tool history of the legacy project a migration came from.
 *
 * A native project keeps its own conversation, because the legacy one is about
 * objects and revisions that no longer exist. What a reviewer still needs is to
 * see what was done before: so the history is served for reading and never
 * copied, and it carries no approval and no review conclusion.
 */
export const NativeMigrationHistorySchema = z.strictObject({
  /** The legacy project this history belongs to; null when there is none. */
  legacyProject: z.string().min(1).max(128).nullable(),
  /** True when this native project was not produced by a migration. */
  absent: z.boolean(),
  /** The legacy branch the history was recorded on. */
  branch: z.string().min(1).max(128).nullable(),
  messages: z.array(z.strictObject({
    id: z.string().min(1).max(128),
    at: z.int(),
    kind: z.enum(["user", "assistant", "tool", "review", "notice"]),
    text: z.string().max(64_000),
    /** The tool that produced it, for a tool message. */
    tool: z.string().max(256).optional(),
    status: z.string().max(32).optional(),
    elapsedMs: z.int().optional(),
  })).max(10_000),
  /** True when earlier messages exist before this page. */
  more: z.boolean(),
});
