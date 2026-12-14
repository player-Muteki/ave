import { z } from "zod";

export const IdSchema = z.uuid();
export const HashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const NameSchema = z.string().trim().min(1).max(180).regex(/^[^\u0000-\u001f]+$/);
export const BlobRefSchema = z.strictObject({
  sha256: HashSchema,
  bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  mediaType: z.string().min(1).max(128),
});
export type BlobRef = z.infer<typeof BlobRefSchema>;
export const FrameSchema = z.int().nonnegative();
export const RangeSchema = z.strictObject({ start: FrameSchema, end: FrameSchema })
  .refine(({ start, end }) => end > start, "需要非空的左闭右开帧区间");
export type FrameRange = z.infer<typeof RangeSchema>;
export const RateSchema = z.strictObject({ num: z.int().positive(), den: z.int().positive() });
export type Rate = z.infer<typeof RateSchema>;
export const CursorSchema = z.strictObject({ frame: FrameSchema, selection: z.array(z.int().positive()).max(8192) });
export type Cursor = z.infer<typeof CursorSchema>;

export const CreateProjectSchema = z.strictObject({
  name: NameSchema,
  width: z.int().min(16).max(16384).default(1920),
  height: z.int().min(16).max(16384).default(1080),
  fps: z.number().min(1).max(240).default(24),
});
export type CreateProject = z.input<typeof CreateProjectSchema>;
export const ClipSchema = z.strictObject({
  id: z.int(), item: z.int(), name: z.string(), start: FrameSchema, end: FrameSchema,
  enabled: z.boolean(), signature: HashSchema, sourceItem: z.int().positive().optional(),
  sourceIn: z.int(), sourceOut: z.int(), speed: z.number(), reverse: z.boolean(), variable: z.boolean(),
});
export type Clip = z.infer<typeof ClipSchema>;
export const ticksPerSecond = 254_016_000_000;
export const TrackSchema = z.strictObject({
  id: z.int(), kind: z.enum(["video", "audio"]), name: z.string(),
  locked: z.boolean(), muted: z.boolean(), clips: z.array(ClipSchema),
  enabled: z.boolean().optional(), solo: z.boolean().optional(), signature: HashSchema.optional(),
});
export const TimelineSchema = z.strictObject({
  sequence: z.int(), width: z.int().positive(), height: z.int().positive(), fps: RateSchema,
  frames: FrameSchema, tracks: z.array(TrackSchema),
});
export type Timeline = z.infer<typeof TimelineSchema>;
export const ChangeSchema = z.strictObject({
  type: z.enum(["add", "remove", "modify", "track", "sequence"]),
  track: z.string(), name: z.string(), start: FrameSchema, end: FrameSchema,
});
export type Change = z.infer<typeof ChangeSchema>;
export const MediaInfoSchema = z.strictObject({
  format: z.string(), duration: z.number().nonnegative(), frames: FrameSchema.nullable(),
  width: z.int().nonnegative(), height: z.int().nonnegative(), fps: RateSchema.nullable(),
  timeBase: RateSchema.optional(), rotation: z.number().optional(),
  video: z.boolean(), audio: z.boolean(), sampleRate: z.int().nonnegative(),
  streams: z.array(z.strictObject({
    type: z.string(), codec: z.string(), channels: z.int().nonnegative().optional(), sampleRate: z.int().nonnegative().optional(),
  })),
});
export type MediaInfo = z.infer<typeof MediaInfoSchema>;
export const AssetSchema = z.strictObject({
  id: IdSchema, item: z.int().positive(), name: NameSchema, source: BlobRefSchema, info: MediaInfoSchema,
  // A full-resolution PNG for still formats FilmCraft cannot open directly. source always identifies the original.
  editSource: BlobRefSchema.extend({ mediaType: z.literal("image/png") }).optional(),
  aliases: z.array(z.int().positive()).optional(),
});
export type Asset = z.infer<typeof AssetSchema>;

/** One decoded picture may occupy an arbitrary number of timeline frames. */
export function isStill(asset: Asset) {
  return asset.info?.frames === 1 && asset.info.video && !asset.info.audio;
}

export const AnnotationSchema = z.strictObject({
  key: z.string(), name: z.string(), track: z.string(),
  start: FrameSchema, end: FrameSchema, signature: HashSchema,
});
export type Annotation = z.infer<typeof AnnotationSchema>;
export const RevisionSchema = z.strictObject({
  assets: z.array(AssetSchema), annotations: z.array(AnnotationSchema).default([]), cursor: CursorSchema.optional(),
  id: IdSchema, parent: IdSchema.nullable(), createdAt: z.int(), label: z.string(),
  hash: HashSchema, renderHash: HashSchema.optional(), timeline: TimelineSchema, changes: z.array(ChangeSchema),
});
export type Revision = z.infer<typeof RevisionSchema>;
export const BranchSchema = z.strictObject({
  id: IdSchema, name: NameSchema, head: IdSchema, fork: IdSchema.nullable(),
});
export const ProjectSummarySchema = z.strictObject({
  id: IdSchema, name: NameSchema, version: z.int().positive(), activeBranch: IdSchema,
  updatedAt: z.int(), notify: z.boolean(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export const ProjectSchema = ProjectSummarySchema.extend({
  branches: z.array(BranchSchema), revision: IdSchema, assets: z.array(AssetSchema),
  cursor: CursorSchema, timeline: TimelineSchema, changes: z.array(ChangeSchema),
  captionCount: z.int().positive().optional(),
  selfReview: z.enum(["watch", "refine", "pass"]).nullable(),
  canUndo: z.boolean(), canRedo: z.boolean(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const FilmCommandSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9.]{1,100}$/),
  params: z.record(z.string(), z.unknown()).optional(),
});
export const BatchSchema = z.array(FilmCommandSchema).min(1).max(4096);
export type FilmCommand = z.infer<typeof FilmCommandSchema>;
export const DescriptorSchema = z.object({
  id: z.string(), label: z.string(), params: z.string(),
  policy: z.enum(["edit", "inspect", "approval", "managed"]),
});
export type Descriptor = z.infer<typeof DescriptorSchema>;
