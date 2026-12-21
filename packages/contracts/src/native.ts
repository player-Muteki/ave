/** Native-only protocol v4 payloads for `.ave` projects and typed operations. */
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
const nativeGeometry = z.strictObject({
  codedSize: z.tuple([z.int().positive(), z.int().positive()]).optional(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
  pixelAspect: ratio.optional(),
});
const nativeColor = z.strictObject({
  primaries: z.string().min(1).max(64),
  transfer: z.string().min(1).max(64),
  matrix: z.string().min(1).max(64).optional(),
});

export const NativeOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("asset.bind"),
    assetId: z.string().min(1).max(128),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    videoTimeBase: ratio.optional(),
    audioRate: z.int().positive().optional(),
    audioChannels: z.int().positive().optional(),
    geometry: nativeGeometry.optional(),
    color: nativeColor.optional(),
  }),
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
    anchor: ratio.optional(),
    fitMode: z.literal("fit").optional(),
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
    op: z.literal("layer.place"),
    layerId: z.string().min(1).max(128).optional(),
    trackId: z.string().min(1).max(128).optional(),
    frames: halfOpen,
    assetId: z.string().min(1).max(128),
    sourceRevision: z.string().min(1).max(128).optional(),
    sourceFrame: z.int().nonnegative().optional(),
    sourceBounds: z.tuple([
      z.int().nonnegative(), z.int().nonnegative(), z.int().nonnegative(), z.int().nonnegative(),
    ]).optional(),
    opacity: ratio.optional(),
    anchor: ratio.optional(),
    order: z.int().optional(),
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
  kind: z.enum(["asset", "clip", "caption", "layer", "marker", "track"]),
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

/** What an export produces. Only the specifications that were verified end to end. */
export const NativeExportFormatSchema = z.enum(["h264", "hevc", "prores", "png", "lossless", "wav", "flac"]);
export type NativeExportFormat = z.infer<typeof NativeExportFormatSchema>;

export const NativeExportRequestSchema = z.strictObject({
  project: z.uuid(),
  revision: z.uuid(),
  /** The range to render. Omitted means the whole program. */
  range: z.tuple([z.int().nonnegative(), z.int().positive()]).optional(),
  format: NativeExportFormatSchema,
  /** Video quality, when the format takes one (H.264 or HEVC). */
  quality: z.int().min(0).max(100).optional(),
  /** Whether visible captions are drawn into the picture. */
  burnCaptions: z.boolean().optional(),
  /** Caller idempotency key, scoped by authenticated device and project. */
  requestId: z.string().min(1).max(128).optional(),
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
export type NativeExportPending = z.infer<typeof NativeExportPendingSchema>;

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
  audioAdjustments: z.array(z.strictObject({
    clipId: z.string().min(1).max(128),
    assetId: z.string().min(1).max(128),
    requestedSourceSamples: z.int().nonnegative(),
    availableSourceSamples: z.int().nonnegative(),
    paddedSourceSamples: z.int().nonnegative(),
    trimmedSourceSamples: z.int().nonnegative(),
  })).optional(),
});

export const NativeExportStatusSchema = NativeExportPendingSchema.extend({
  state: z.enum(["pending", "claimed", "approved", "refused", "expired"]),
  /** Present only after independent decode QA has approved the artifact. */
  result: NativeExportResultSchema.optional(),
});
export type NativeExportStatus = z.infer<typeof NativeExportStatusSchema>;

export const NativeExportApproveSchema = z.strictObject({
  project: z.uuid(),
  /** The digest the approval was granted against. */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  allow: z.boolean(),
});

export const NativeExportDownloadSchema = z.strictObject({
  project: z.uuid(),
  /** Only the approved delivery with this exact digest can be read. */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  offset: z.int().nonnegative(),
  length: z.int().positive().max(256 * 1024),
});

export const NativeExportChunkSchema = z.strictObject({
  project: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  /** The revision the approved artifact was rendered from. */
  revision: z.uuid(),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
  /** Hash of this chunk, not of the whole artifact (which is in blob). */
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  blob: NativeExportResultSchema.shape.blob,
});

export const NativePreviewRequestSchema = z.strictObject({
  project: z.uuid(),
  revision: z.uuid(),
  /** PNG requires a one-frame range; H.264 is limited to a short interval. */
  range: z.tuple([z.int().nonnegative(), z.int().positive()]).optional(),
  format: z.enum(["h264", "png"]),
  quality: z.int().min(0).max(100).optional(),
  burnCaptions: z.boolean().optional(),
  /** Output scale for interactive previews, never larger than the master. */
  scale: z.number().positive().max(1).optional(),
});
export type NativePreviewRequest = z.infer<typeof NativePreviewRequestSchema>;

/** A temporary preview, explicitly distinct from an approved export. */
export const NativePreviewResultSchema = NativeExportResultSchema.extend({
  id: z.uuid(),
  project: z.uuid(),
  revision: z.uuid(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.int().positive(),
});
export type NativePreviewResult = z.infer<typeof NativePreviewResultSchema>;

export const NativePreviewDownloadSchema = z.strictObject({
  id: z.uuid(),
  project: z.uuid(),
  offset: z.int().nonnegative(),
  length: z.int().positive().max(256 * 1024),
});
export type NativePreviewDownload = z.infer<typeof NativePreviewDownloadSchema>;

export const NativePreviewChunkSchema = z.strictObject({
  id: z.uuid(),
  project: z.uuid(),
  revision: z.uuid(),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
  /** Hash of this chunk, not of the whole preview (which is in blob). */
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  blob: NativeExportResultSchema.shape.blob,
});

/** Media registered by the daemon after a verified native upload. */
export const NativeMediaAssetSchema = z.strictObject({
  id: z.string().min(1).max(128),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaType: z.string().min(1).max(128),
  bytes: z.string().regex(/^(0|[1-9]\d{0,12})$/),
  videoTimeBase: ratio.optional(),
  audioRate: z.int().positive().optional(),
  audioChannels: z.int().positive().optional(),
  geometry: z.strictObject({
    codedSize: z.tuple([z.int().nonnegative(), z.int().nonnegative()]),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    pixelAspect: ratio,
  }).optional(),
  color: nativeColor.optional(),
  frames: z.int().nonnegative().optional(),
});
export type NativeMediaAsset = z.infer<typeof NativeMediaAssetSchema>;

/** Create a project by placing every registered asset in full, in array order. */
export const NativeCreateFromMediaSchema = z.strictObject({
  name: z.string().trim().min(1).max(180),
  /** Idempotency is scoped by the authenticated device on the daemon. */
  requestId: z.string().min(1).max(128),
  size: z.tuple([z.int().min(16).max(16384), z.int().min(16).max(16384)]),
  fps: ratio,
  audioRate: z.int().positive().max(768000),
  assets: z.array(z.strictObject({
    id: z.string().min(1).max(128),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.string().regex(/^(0|[1-9]\d{0,12})$/),
    mediaType: z.string().min(1).max(128),
  })).min(1).max(64),
});
export type NativeCreateFromMedia = z.infer<typeof NativeCreateFromMediaSchema>;

const nativeMediaName = z.string().trim().min(1).max(255)
  .regex(/^[^\/\\\u0000-\u001f]+$/, "文件名不能包含路径或控制字符");
const nativeUpload = z.strictObject({ upload: z.uuid() });
export const NativeMediaUploadReceiptSchema = nativeUpload.extend({
  offset: z.int().nonnegative().max(2 ** 43),
  expiresAt: z.int().positive(),
});

export const NativeMediaUploadBeginSchema = z.strictObject({
  /** A display name and MIME hint only; the daemon never opens this path. */
  name: nativeMediaName,
  bytes: z.int().positive().max(2 ** 43),
  mediaType: z.string().min(1).max(128).optional(),
  resume: z.uuid().optional(),
});
export const NativeMediaUploadChunkSchema = nativeUpload.extend({
  offset: z.int().nonnegative().max(2 ** 43),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const NativeMediaUploadFinishSchema = nativeUpload.extend({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  assetId: z.string().min(1).max(128),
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

/** Bounded JSON evidence after the daemon removes paths and inline payloads. */
export type NativeJson = string | number | boolean | null | NativeJson[] | { [key: string]: NativeJson };
export const NativeJsonSchema: z.ZodType<NativeJson> = z.lazy(() => z.union([
  z.string().max(4096), z.number(), z.boolean(), z.null(),
  z.array(NativeJsonSchema).max(512),
  z.record(z.string().min(1).max(128), NativeJsonSchema),
]));

const pixelSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const pixelRequestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/);
const pixelBlob = z.strictObject({
  sha256: pixelSha256,
  bytes: z.string().regex(/^(0|[1-9]\d*)$/),
  mediaType: z.string().min(1).max(128),
});
const pixelCandidate = NativeCandidateRefSchema.extend({
  expectedVersion: z.int().positive(),
  revision: z.uuid(),
  sourceSha256: pixelSha256,
});
const pixelRegion = z.strictObject({
  x: z.int().nonnegative().max(1024),
  y: z.int().nonnegative().max(1024),
  width: z.int().nonnegative().max(1024),
  height: z.int().nonnegative().max(1024),
});
const pixelBounds = pixelRegion.extend({
  width: z.int().positive().max(1024),
  height: z.int().positive().max(1024),
});

export const NativePixelweaveObserveViewSchema = z.strictObject({
  crop: z.tuple([
    z.int().nonnegative().max(1024), z.int().nonnegative().max(1024),
    z.int().positive().max(1024), z.int().positive().max(1024),
  ]).optional(),
  zoom: z.number().min(1).max(4).optional(),
  sampleMetrics: z.boolean().optional(),
  includePixels: z.literal(false).optional(),
  returnInlineImage: z.literal(false).optional(),
});

export const NativePixelweaveObserveRequestSchema = pixelCandidate.extend({
  observe: NativePixelweaveObserveViewSchema.optional(),
});

const pixelEdit = pixelCandidate.extend({
  requestId: pixelRequestId,
  frame: z.literal(0),
  bounds: pixelBounds,
  protect: pixelRegion,
  frames: halfOpen,
  trackId: z.string().min(1).max(128),
  intent: z.string().trim().min(1).max(512),
  changes: z.array(z.strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
    kind: z.literal("vector"),
    guide: z.strictObject({
      svg: z.string().min(1).max(262_144),
      opacity: z.number().min(0).max(1),
      featherPx: z.number().min(0).max(32).optional(),
      matchCamera: z.boolean().optional(),
    }),
  })).min(1).max(16),
  precision: z.literal("srgb8-derived").optional(),
  observe: NativePixelweaveObserveViewSchema.optional(),
});
export const NativePixelweavePrepareRequestSchema = pixelEdit;
export const NativePixelweaveCommitRequestSchema = pixelEdit.extend({
  approvalDigest: pixelSha256,
});

export const NativePixelweaveConvertRequestSchema = pixelCandidate.extend({
  requestId: pixelRequestId,
});
export const NativePixelweaveRenderRequestSchema = pixelCandidate.extend({
  requestId: pixelRequestId,
  referenceSha256: pixelSha256,
});

export const NativePixelweaveCapabilitiesSchema = z.strictObject({
  available: z.boolean(),
  version: z.string().max(64).optional(),
  packageVersion: z.string().max(64).optional(),
  contract: z.string().max(128).optional(),
  operations: z.array(z.enum([
    "capabilities", "observe", "draft", "prepare", "commit",
    "verify", "convert", "render", "audit",
  ])).max(16),
  precisions: z.array(z.string().min(1).max(64)).max(16),
  maxDimension: z.int().positive().optional(),
  reason: z.string().max(512).optional(),
  phases: z.array(z.string().min(1).max(64)).max(16),
  hostAuthorization: z.boolean(),
  independentAudit: z.boolean(),
});
export const NativePixelweaveCapabilitiesResultSchema = z.strictObject({
  available: z.boolean(),
  capabilities: NativePixelweaveCapabilitiesSchema.optional(),
  reason: z.string().max(512).optional(),
});

export const NativePixelweaveObserveResultSchema = z.strictObject({
  candidate: NativeCandidateSchema,
  observe: NativeJsonSchema,
  isolated: z.boolean(),
});
export const NativePixelweavePrepareResultSchema = z.strictObject({
  stage: z.literal("prepare"),
  approvalDigest: pixelSha256,
  preview: pixelBlob.optional(),
  prepared: NativeJsonSchema,
  draft: NativeJsonSchema,
  observe: NativeJsonSchema.optional(),
  isolated: z.boolean(),
});
export const NativePixelweaveCommitResultSchema = z.strictObject({
  stage: z.literal("commit"),
  approvalDigest: pixelSha256,
  candidate: NativeCandidateSchema,
  asset: pixelBlob,
  regions: z.strictObject({
    outsideChanged: z.int().nonnegative(),
    protectedChanged: z.int().nonnegative(),
    authorizedChanged: z.int().nonnegative(),
    passed: z.boolean(),
  }),
  isolated: z.boolean(),
  draft: NativeJsonSchema,
  observe: NativeJsonSchema.optional(),
  verify: NativeJsonSchema.optional(),
  audit: NativeJsonSchema.optional(),
  commit: z.strictObject({
    status: z.string().min(1).max(128),
    epoch: z.int().nonnegative(),
  }).optional(),
});
export const NativePixelweaveMediaResultSchema = z.strictObject({
  tool: z.enum(["convert", "render"]),
  candidate: NativeCandidateSchema,
  asset: pixelBlob,
  report: NativeJsonSchema,
  audit: NativeJsonSchema.optional(),
  size: z.tuple([z.int().positive().max(1024), z.int().positive().max(1024)]).optional(),
  isolated: z.boolean(),
});
