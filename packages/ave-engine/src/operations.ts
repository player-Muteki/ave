/**
 * Typed edit operations.
 *
 * An operation is a discriminated union, never a command string with free
 * parameters. An unknown operation is refused rather than forwarded, so a
 * client cannot smuggle an untyped edit through the engine.
 *
 * Every operation that creates an object carries the identifier the caller
 * wants. When the caller omits one, the engine derives it deterministically
 * from the request and the operation's position, never from a clock, a random
 * number or process state: replaying the same batch must produce the same
 * identifiers.
 */
import { z } from "zod";
import {
  ColorSchema,
  ExactIntegerSchema,
  GeometrySchema,
  IdentifierSchema,
  IntervalSchema,
  RatioSchema,
  Sha256Schema,
} from "@ave/project-model";

const clipRef = z.strictObject({ clipId: IdentifierSchema });
const newClipId = IdentifierSchema.optional();

/** Reference an existing clip. */
export const ClipRefSchema = clipRef;

export const AssetBindOperationSchema = z.strictObject({
  op: z.literal("asset.bind"),
  assetId: IdentifierSchema,
  sha256: Sha256Schema,
  videoTimeBase: RatioSchema.optional(),
  audioRate: z.int().positive().optional(),
  audioChannels: z.int().positive().optional(),
  geometry: GeometrySchema.optional(),
  color: ColorSchema.optional(),
});

export const PlaceOperationSchema = z.strictObject({
  op: z.literal("clip.place"),
  assetId: IdentifierSchema,
  sourcePts: IntervalSchema,
  /** Where the clip starts in the output. */
  atFrame: ExactIntegerSchema,
  trackId: IdentifierSchema.optional(),
  clipId: newClipId,
});

export const TrimOperationSchema = z.strictObject({
  op: z.literal("clip.trim"),
  clipId: IdentifierSchema,
  sourcePts: IntervalSchema,
  frames: IntervalSchema,
});

export const SplitOperationSchema = z.strictObject({
  op: z.literal("clip.split"),
  clipId: IdentifierSchema,
  /** The cut position, in the clip's source ticks. */
  atSourcePts: ExactIntegerSchema,
  headClipId: newClipId,
  tailClipId: newClipId,
});

export const MoveOperationSchema = z.strictObject({
  op: z.literal("clip.move"),
  clipId: IdentifierSchema,
  /** The new output interval. */
  frames: IntervalSchema,
});

export const DeleteOperationSchema = z.strictObject({
  op: z.literal("clip.delete"),
  clipId: IdentifierSchema,
});

export const RippleDeleteOperationSchema = z.strictObject({
  op: z.literal("clip.rippleDelete"),
  clipId: IdentifierSchema,
  /** The output interval to remove; the rest of the clip closes up after it. */
  frames: IntervalSchema,
});

export const RetimeOperationSchema = z.strictObject({
  op: z.literal("clip.retime"),
  clipId: IdentifierSchema,
  speed: RatioSchema.optional(),
  reverse: z.boolean().optional(),
  /** The new output interval implied by the mapping. */
  frames: IntervalSchema,
});

export const TransformOperationSchema = z.strictObject({
  op: z.literal("clip.transform"),
  clipId: IdentifierSchema,
  scale: RatioSchema.optional(),
  opacity: RatioSchema.optional(),
  anchor: RatioSchema.optional(),
  /** Only the default fit is executable in this version; native/fill are refused. */
  fitMode: z.literal("fit").optional(),
});

export const CaptionAddOperationSchema = z.strictObject({
  op: z.literal("caption.add"),
  cueId: newClipId,
  trackId: IdentifierSchema.optional(),
  frames: IntervalSchema,
  text: z.string().min(1).max(4096),
  fontId: IdentifierSchema,
});

export const CaptionMoveOperationSchema = z.strictObject({
  op: z.literal("caption.move"),
  cueId: IdentifierSchema,
  frames: IntervalSchema,
});

export const CaptionEditOperationSchema = z.strictObject({
  op: z.literal("caption.edit"),
  cueId: IdentifierSchema,
  text: z.string().min(1).max(4096),
});

export const MarkerAddOperationSchema = z.strictObject({
  op: z.literal("marker.add"),
  markerId: newClipId,
  name: z.string().min(1).max(180),
  frames: IntervalSchema,
  note: z.string().max(4096).optional(),
});

export const MarkerMoveOperationSchema = z.strictObject({
  op: z.literal("marker.move"),
  markerId: IdentifierSchema,
  frames: IntervalSchema,
});

export const MarkerRenameOperationSchema = z.strictObject({
  op: z.literal("marker.rename"),
  markerId: IdentifierSchema,
  name: z.string().min(1).max(180),
  note: z.string().max(4096).optional(),
});

export const MarkerRemoveOperationSchema = z.strictObject({
  op: z.literal("marker.remove"),
  markerId: IdentifierSchema,
});

export const LayerPlaceOperationSchema = z.strictObject({
  op: z.literal("layer.place"),
  layerId: newClipId,
  trackId: IdentifierSchema.optional(),
  frames: IntervalSchema,
  /** The asset this layer shows. It must already be in the project. */
  assetId: IdentifierSchema,
  /** Where the picture came from, for traceability. */
  sourceRevision: IdentifierSchema.optional(),
  sourceFrame: ExactIntegerSchema.optional(),
  sourceBounds: z.tuple([
    ExactIntegerSchema, ExactIntegerSchema, ExactIntegerSchema, ExactIntegerSchema,
  ]).optional(),
  opacity: RatioSchema.optional(),
  anchor: RatioSchema.optional(),
  order: z.int().optional(),
});

export const LayerTransformOperationSchema = z.strictObject({
  op: z.literal("layer.transform"),
  layerId: IdentifierSchema,
  opacity: RatioSchema.optional(),
  anchor: RatioSchema.optional(),
});

export const GainOperationSchema = z.strictObject({
  op: z.literal("audio.gain"),
  clipId: IdentifierSchema,
  /** Gain as an exact ratio. */
  gain: RatioSchema,
});

export const OperationSchema = z.discriminatedUnion("op", [
  AssetBindOperationSchema,
  PlaceOperationSchema,
  TrimOperationSchema,
  SplitOperationSchema,
  MoveOperationSchema,
  DeleteOperationSchema,
  RippleDeleteOperationSchema,
  RetimeOperationSchema,
  TransformOperationSchema,
  CaptionAddOperationSchema,
  CaptionMoveOperationSchema,
  CaptionEditOperationSchema,
  MarkerAddOperationSchema,
  MarkerMoveOperationSchema,
  MarkerRenameOperationSchema,
  MarkerRemoveOperationSchema,
  LayerPlaceOperationSchema,
  LayerTransformOperationSchema,
  GainOperationSchema,
]);

export type Operation = z.infer<typeof OperationSchema>;
export type OperationKind = Operation["op"];

/** The request both the sidebar and Pi send. */
export const EditRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(128),
  baseRevision: z.string().min(1).max(128),
  expectedVersion: z.int().positive(),
  label: z.string().min(1).max(180).optional(),
  operations: z.array(OperationSchema).min(1).max(4096),
});

export type EditRequest = z.infer<typeof EditRequestSchema>;

/**
 * Operations that need a host decision before they can run. They are refused
 * when they appear inside an ordinary edit batch, so a high-risk action can
 * never be smuggled in alongside ordinary edits.
 */
export const APPROVAL_OPERATIONS = new Set<string>([
  "export.final",
  "export.document",
  "transfer.external",
]);

/** Operations that only read. They never produce a project revision. */
export const READ_ONLY_KINDS = new Set<string>(["inspect.query", "inspect.frame"]);

/** Parse a batch, refusing anything that is not a typed operation. */
export function parseOperations(input: unknown): Operation[] {
  if (!Array.isArray(input)) {
    throw new Error("operations must be an array");
  }
  return input.map((item, index) => {
    const result = OperationSchema.safeParse(item);
    if (!result.success) {
      const issue = result.error.issues[0];
      const op = typeof item === "object" && item !== null ? (item as { op?: unknown }).op : undefined;
      throw new Error(
        `操作 ${index}（${String(op ?? "未知")}）无效：${issue?.message ?? "不是有类型的操作"}；未知操作默认拒绝`,
      );
    }
    return result.data;
  });
}
