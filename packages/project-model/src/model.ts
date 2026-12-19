/**
 * The `.ave` project snapshot, schema version 1.
 *
 * A snapshot describes a work and nothing else: no script entry point, no
 * login, no chat history, no host path, no external URL. Given the snapshot,
 * every immutable resource it references by content hash, and a compatible
 * engine, the work can be rebuilt.
 *
 * These types are pure data. They carry no database, session, approval or
 * device concept, so a project can be interpreted without any of them.
 */
import { z } from "zod";

/** An integer that may be written as a decimal string when it exceeds the safe range. */
export const ExactIntegerSchema = z.union([
  z.number().int().refine(Number.isSafeInteger, "超出安全整数范围的值必须写成十进制字符串"),
  z.string().regex(/^-?(?:0|[1-9]\d*)$/, "必须是十进制整数字符串"),
]);

/** A positive integer ratio that must already be in lowest terms. */
export const RatioSchema = z
  .tuple([ExactIntegerSchema, ExactIntegerSchema])
  .refine(([, den]) => Number(den) > 0, "分母必须为正");

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const IdentifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

/** A half-open `[start, end)` interval over integer ticks or frames. */
export const IntervalSchema = z
  .tuple([ExactIntegerSchema, ExactIntegerSchema])
  .refine(([start, end]) => {
    try {
      return BigInt(end) > BigInt(start);
    } catch {
      return false;
    }
  }, "必须是非空的左闭右开区间");

/** Display direction and pixel geometry. Coordinates are always display pixels. */
export const GeometrySchema = z.strictObject({
  codedSize: z.tuple([z.int().positive(), z.int().positive()]).optional(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  pixelAspect: RatioSchema.default([1, 1]),
});

export const ColorSchema = z.strictObject({
  primaries: z.string().min(1).max(64),
  transfer: z.string().min(1).max(64),
  matrix: z.string().min(1).max(64).optional(),
});

export const AssetSchema = z.strictObject({
  id: IdentifierSchema,
  sha256: Sha256Schema,
  /** The asset's own video time base, as `[num, den]` seconds per tick. */
  videoTimeBase: RatioSchema.optional(),
  audioRate: z.int().positive().optional(),
  audioChannels: z.int().positive().optional(),
  geometry: GeometrySchema.optional(),
  color: ColorSchema.optional(),
});

export const FontAssetSchema = z.strictObject({
  id: IdentifierSchema,
  sha256: Sha256Schema,
});

/**
 * A clip's time remapping is explicit: `speed` and `reverse` are written on the
 * clip itself. There is no implicit retiming, and an absent mapping means the
 * source interval plays one source frame per output frame.
 */
/**
 * Where a clip came from when it was produced by splitting another clip.
 *
 * Splitting creates a traceable new clip rather than a detached one: the child
 * records the parent and the exact intervals on both sides, so the
 * correspondence survives reload, undo and a later re-split.
 */
export const SplitLineageSchema = z.strictObject({
  parentId: IdentifierSchema,
  /** The parent's source interval at the moment of the split. */
  parentSourcePts: IntervalSchema,
  /** The parent's output interval at the moment of the split. */
  parentFrames: IntervalSchema,
  /** The cut position inside the parent, in the parent's source ticks. */
  atSourcePts: ExactIntegerSchema,
});

/**
 * A clip's picture transform. It is separate from the clip's time mapping:
 * moving a clip along the timeline changes `frames`, while a transform changes
 * how the picture is drawn. `lockTransform` guards this, not the position.
 */
export const ClipTransformSchema = z.strictObject({
  /** Uniform scale as an exact ratio. Absent means 1/1. */
  scale: RatioSchema.optional(),
  /** Opacity as an exact ratio in `[0, 1]`. Absent means fully opaque. */
  opacity: RatioSchema.optional(),
  /** Anchor as an exact ratio within the output frame. */
  anchor: RatioSchema.optional(),
  /** How the clip fits the output frame. Absent means fit. */
  fitMode: z.enum(["native", "fit", "fill"]).optional(),
});

export const ClipSchema = z.strictObject({
  id: IdentifierSchema,
  assetId: IdentifierSchema,
  /** Source interval in the asset's time base. */
  sourcePts: IntervalSchema,
  /** Output interval in sequence frames. */
  frames: IntervalSchema,
  /** Constant speed as an exact ratio. Absent means 1/1. */
  speed: RatioSchema.optional(),
  /** Play the source interval backwards. Absent means forward. */
  reverse: z.boolean().optional(),
  /** How the picture is drawn. Absent means no transform. */
  transform: ClipTransformSchema.optional(),
  /** Linear audio gain as an exact non-negative ratio. Absent means 1/1. */
  gain: RatioSchema.optional(),
  /** Set when this clip was produced by splitting another clip. */
  split: SplitLineageSchema.optional(),
  /** Present only when a capability has been declared; otherwise rejected at parse time. */
  freeze: z.unknown().optional(),
});

export const CaptionCueSchema = z.strictObject({
  id: IdentifierSchema,
  frames: IntervalSchema,
  text: z.string().min(1).max(4096),
  fontId: IdentifierSchema,
});

/** One step of a layer's transform. Order matters: scale then rotate differs from rotate then scale. */
export const TransformStepSchema = z.enum(["translate", "rotate", "scale", "opacity"]);

/**
 * Where a layer's picture came from, when it came from an asset rather than
 * being drawn by the engine.
 *
 * The asset is referenced by content hash and stored in the project's own
 * content store, so an adopted layer keeps working after the tool that made it
 * is gone. Nothing in a layer refers back to that tool.
 */
export const LayerSourceSchema = z.strictObject({
  /** The asset this layer shows, referenced by its stable id. */
  assetId: IdentifierSchema,
  /** The revision this layer was produced for, for traceability. */
  sourceRevision: IdentifierSchema.optional(),
  /** The source frame the picture came from. */
  sourceFrame: ExactIntegerSchema.optional(),
  /** The area of the source this picture covers, in the source's pixels. */
  sourceBounds: z.tuple([ExactIntegerSchema, ExactIntegerSchema, ExactIntegerSchema, ExactIntegerSchema]).optional(),
});

export const GraphicLayerSchema = z.strictObject({
  id: IdentifierSchema,
  frames: IntervalSchema,
  /** The picture this layer shows, when it comes from an asset. */
  source: LayerSourceSchema.optional(),
  /** Opacity as an exact ratio in `[0, 1]`. */
  opacity: RatioSchema.default([1, 1]),
  /** Anchor as an exact ratio within the output frame. */
  anchor: RatioSchema.default([1, 2]),
  /**
   * The transform steps in the order they are applied, each at most once.
   * Saved explicitly because an implicit convention would make the same
   * parameters render differently in two engines.
   */
  transformOrder: z.array(TransformStepSchema).max(4).default(["translate", "rotate", "scale", "opacity"]),
  /** Explicit stacking order. Lower is further back. */
  order: z.int().default(0),
});

export const TrackSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: IdentifierSchema,
    kind: z.literal("linked-av"),
    clips: z.array(ClipSchema).max(65536),
  }),
  z.strictObject({
    id: IdentifierSchema,
    kind: z.literal("caption"),
    cues: z.array(CaptionCueSchema).max(65536),
  }),
  z.strictObject({
    id: IdentifierSchema,
    kind: z.literal("graphic"),
    layers: z.array(GraphicLayerSchema).max(65536),
  }),
]);

export const SequenceSchema = z.strictObject({
  id: IdentifierSchema,
  size: z.tuple([z.int().min(16).max(16384), z.int().min(16).max(16384)]),
  /** Sequence frame rate as an exact ratio. */
  fps: RatioSchema,
  audioRate: z.int().positive(),
  tracks: z.array(TrackSchema).max(4096),
  /** Rejected at parse time until the capability exists. */
  transitions: z.unknown().optional(),
  keyframes: z.unknown().optional(),
  onLoad: z.unknown().optional(),
});

/** A constraint the engine can check. Only an authorized user may lift one. */
/**
 * A constraint is identified by its kind and its subject, exactly as the plan's
 * snapshot example writes it. An optional `id` labels it for reporting; it is
 * not required, because requiring one would reject the documented shape.
 */
export const ConstraintSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("lockTransform"),
    clipId: IdentifierSchema,
    id: IdentifierSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("protectContent"),
    clipId: IdentifierSchema,
    sourcePts: IntervalSchema,
    id: IdentifierSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("protectOutput"),
    frames: IntervalSchema,
    id: IdentifierSchema.optional(),
  }),
]);

/** A note bound to content rather than to an output position. */
export const AnnotationSchema = z.strictObject({
  id: IdentifierSchema,
  anchor: z.strictObject({
    kind: z.literal("content"),
    clipId: IdentifierSchema,
    sourcePts: IntervalSchema,
  }),
  text: z.string().min(1).max(16384),
});

/**
 * A marker: a named point or range on the program.
 *
 * A marker carries intent about the program rather than about a piece of
 * media, so it is anchored to an output range. It is separate from an
 * annotation, which follows the content it is about.
 */
export const MarkerSchema = z.strictObject({
  id: IdentifierSchema,
  name: z.string().min(1).max(180),
  /** The output range this marker covers. A single point is a one-frame range. */
  frames: IntervalSchema,
  /** A note about what the marker is for. */
  note: z.string().max(4096).optional(),
  /** Who placed it, for a marker that came from a review. */
  author: z.enum(["owner", "operator", "pi"]).optional(),
});
export type Marker = z.infer<typeof MarkerSchema>;

export const SnapshotSchema = z.strictObject({
  format: z.literal("ave"),
  schemaVersion: z.literal(1),
  assets: z.array(AssetSchema).max(65536),
  fonts: z.array(FontAssetSchema).max(4096).default([]),
  sequence: SequenceSchema,
  constraints: z.array(ConstraintSchema).max(65536).default([]),
  annotations: z.array(AnnotationSchema).max(65536).default([]),
  markers: z.array(MarkerSchema).max(65536).default([]),
});

export type ExactInteger = z.infer<typeof ExactIntegerSchema>;
export type Asset = z.infer<typeof AssetSchema>;
export type FontAsset = z.infer<typeof FontAssetSchema>;
export type SplitLineage = z.infer<typeof SplitLineageSchema>;
export type TransformStep = z.infer<typeof TransformStepSchema>;
export type ClipTransform = z.infer<typeof ClipTransformSchema>;
export type Clip = z.infer<typeof ClipSchema>;
export type CaptionCue = z.infer<typeof CaptionCueSchema>;
export type LayerSource = z.infer<typeof LayerSourceSchema>;
export type GraphicLayer = z.infer<typeof GraphicLayerSchema>;
export type Track = z.infer<typeof TrackSchema>;
export type Sequence = z.infer<typeof SequenceSchema>;
export type Constraint = z.infer<typeof ConstraintSchema>;
export type Annotation = z.infer<typeof AnnotationSchema>;
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const SCHEMA_VERSION = 1;
