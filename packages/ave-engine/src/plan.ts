/**
 * Render planning.
 *
 * A render plan is data, not a command line. It says which source frame each
 * output frame shows, how layers stack, which audio samples a range covers and
 * which encoding profile to use, all as enumerations and exact integers. The
 * execution layer translates a plan into process arguments; the plan itself
 * never contains a filter string, a path or anything else a caller could
 * inject.
 *
 * A partial preview, a full preview, a single frame and a final delivery all
 * come from the same planning logic. Only the output profile differs, so a
 * proxy and a master cannot disagree about where a cut is.
 */
import {
  ModelError,
  PresentationIndex,
  Ratio,
  canonicalBytes,
  clipMappings,
  halfOpen,
  resolveFrame,
  sampleGrid,
  sequenceFrames,
  type ClipMapping,
  type HalfOpen,
  type Snapshot,
} from "@ave/project-model";
import { sha256Bytes } from "./digest.js";

/** What a render produces. Every profile is an exact, declared specification. */
export type OutputProfile =
  | { readonly kind: "preview"; readonly width: number; readonly height: number; readonly fps: readonly [number, number] }
  | { readonly kind: "proxy"; readonly width: number; readonly height: number; readonly fps: readonly [number, number] }
  | { readonly kind: "master"; readonly width: number; readonly height: number; readonly fps: readonly [number, number] }
  | { readonly kind: "frame"; readonly frame: number; readonly width: number; readonly height: number };

export type EncodingProfile =
  | { readonly kind: "h264"; readonly quality: number; readonly audio: "aac" | "none" }
  | { readonly kind: "hevc"; readonly quality: number; readonly audio: "aac" | "none" }
  /**
   * ProRes, for a workflow that hands the result to a finishing system. The
   * profile is named rather than free, so a caller cannot pick an arbitrary
   * encoder configuration.
   */
  | { readonly kind: "prores"; readonly profile: "proxy" | "lt" | "standard" | "hq"; readonly audio: "pcm" | "none" }
  | { readonly kind: "png"; readonly depth: 8 | 16 }
  | { readonly kind: "pcm"; readonly rate: number }
  | { readonly kind: "wav"; readonly rate: number }
  | { readonly kind: "flac"; readonly rate: number }
  /**
   * A lossless reference. Used to check that a render shows the frames the
   * plan names, because a lossy codec changes pixel values and cannot be
   * compared exactly.
   */
  | { readonly kind: "lossless"; readonly audio: "pcm" | "none" };

/** One output frame and the source frame it shows. */
export interface FrameSource {
  readonly frame: number;
  readonly clipId: string;
  readonly assetId: string;
  /** Index of the source frame in presentation order. */
  readonly sourceFrame: number;
  /** Source interval this output frame occupies, as exact ratios. */
  readonly sourceStart: string;
  readonly sourceEnd: string;
}

export interface LayerOp {
  readonly kind: "clip" | "caption" | "graphic";
  readonly id: string;
  readonly order: number;
  /** Opacity as an exact ratio string, or undefined when fully opaque. */
  readonly opacity?: string;
  /** Uniform clip scale, or undefined at its original size. */
  readonly scale?: string;
  /** Anchor as an exact ratio string. */
  readonly anchor?: string;
  /** How a clip fits the output. Non-default modes are refused below. */
  readonly fitMode?: "native" | "fit" | "fill";
  /** Transform steps in application order. */
  readonly transformOrder?: readonly string[];
  /** Output frame interval this graphic layer covers, half open. */
  readonly frames?: readonly [number, number];
  /** Asset source for an asset-backed graphic layer. */
  readonly source?: {
    readonly assetId: string;
    readonly sourceBounds?: readonly [number, number, number, number];
  };
}

export interface CaptionOp {
  readonly id: string;
  readonly text: string;
  readonly fontId: string;
  /** Output frames this cue covers, half open. */
  readonly frames: readonly [number, number];
}

export interface AudioOp {
  readonly clipId: string;
  readonly assetId: string;
  /** Source sample interval, exact integers as strings. */
  readonly sourceSamples: readonly [string, string];
  /** Output sample interval, exact integers as strings. */
  readonly outputSamples: readonly [string, string];
  /**
   * How many channels the source carries, as the project recorded it.
   *
   * The mix depends on it: a mono source is heard on both sides, a stereo
   * source keeps its sides, and a surround source is folded into the pair.
   * A plan that did not carry this would produce a different sound from the
   * same project depending on what the executor guessed.
   */
  readonly sourceChannels: number;
  /** Linear audio gain as an exact ratio string. Absent means 1/1. */
  readonly gain?: string;
}

export interface RenderPlan {
  /** Half-open output frame range this plan covers. */
  readonly frames: readonly [number, number];
  readonly profile: OutputProfile;
  readonly encoding: EncodingProfile;
  /** One entry per output frame, in order. */
  readonly frameSources: readonly FrameSource[];
  /** Layers in explicit stacking order. */
  readonly layers: readonly LayerOp[];
  readonly captions: readonly CaptionOp[];
  readonly audio: readonly AudioOp[];
  /** Output sample interval covered by the range. */
  readonly sampleRange: readonly [string, string];
  /** Content hash of the plan's own canonical bytes. */
  readonly digest: string;
}

export interface PlanOptions {
  readonly range?: HalfOpen;
  readonly profile: OutputProfile;
  readonly encoding: EncodingProfile;
  /** Presentation index per asset id. Required: frame selection needs it. */
  readonly indexes: ReadonlyMap<string, PresentationIndex>;
  /** Whether visible captions are drawn into the picture. */
  readonly burnCaptions?: boolean;
}

/**
 * Compile a render plan.
 *
 * Every output frame in the range is resolved to the source frame it shows, so
 * a plan can be checked against the baseline tables without running anything.
 * A frame the project does not cover is a failure, not a silent gap: the plan
 * would otherwise describe a picture nothing can produce.
 */
export function plan(snapshot: Snapshot, options: PlanOptions): RenderPlan {
  const total = sequenceFrames(snapshot);
  const range = options.range ?? halfOpen(0n, total, "渲染范围");
  if (range.end > total) {
    throw new ModelError("INVALID_ARGUMENT", `渲染范围超出成片：${range.end.toString()} > ${total.toString()}`);
  }
  if (range.end <= range.start) {
    throw new ModelError("INVALID_ARGUMENT", "渲染范围必须非空");
  }

  const mappings = clipMappings(snapshot);
  // Pure audio encodings have no base picture: the executor sums every
  // overlapping audio operation instead of selecting one clip. For picture
  // outputs resolveFrame selects only one base clip, so until the executor
  // composites several base clips an overlap would silently drop the upper
  // track. Refuse only overlaps that intersect this render range; graphic
  // layers and captions have their own explicit path.
  const pictureOutput = options.encoding.kind !== "pcm"
    && options.encoding.kind !== "wav"
    && options.encoding.kind !== "flac";
  if (pictureOutput) {
    const active: ClipMapping[] = [];
    for (const mapping of mappings) {
      for (let i = active.length - 1; i >= 0; i--) {
        const other = active[i]!;
        if (other.output.end <= mapping.output.start) {
          active.splice(i, 1);
          continue;
        }
        const overlapEnd = mapping.output.end < other.output.end ? mapping.output.end : other.output.end;
        if (mapping.output.start < overlapEnd && overlapEnd > range.start && mapping.output.start < range.end) {
          throw new ModelError(
            "CAPABILITY_UNAVAILABLE",
            `片段 ${other.clip.id} 与 ${mapping.clip.id} 的基础画面在重叠区间尚未实现多轨合成，不会静默丢弃上层轨道`,
          );
        }
      }
      active.push(mapping);
    }
  }

  const frameSources: FrameSource[] = [];
  for (let frame = range.start; frame < range.end; frame++) {
    const resolved = resolveFrame(snapshot, frame, options.indexes);
    if (resolved.kind !== "frame") {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `成片帧 ${frame.toString()} 没有可渲染的源帧：${resolved.reason}`,
      );
    }
    frameSources.push({
      frame: Number(frame),
      clipId: resolved.clipId,
      assetId: resolved.assetId,
      sourceFrame: resolved.sourceFrame,
      sourceStart: resolved.sourceRange.start.toString(),
      sourceEnd: resolved.sourceRange.end.toString(),
    });
  }

  const layers: LayerOp[] = [];
  for (const mapping of mappings) {
    const output = mapping.output;
    if (output.end <= range.start || output.start >= range.end) continue;
    const fitMode = mapping.clip.transform?.fitMode;
    if (fitMode !== undefined && fitMode !== "fit") {
      throw new ModelError(
        "CAPABILITY_UNAVAILABLE",
        `片段 ${mapping.clip.id} 的 fitMode=${fitMode} 尚未实现；当前只执行 fit，不会静默改成其他构图`,
      );
    }
    layers.push({
      kind: "clip",
      id: mapping.clip.id,
      order: 0,
      ...(fitMode ? { fitMode } : {}),
      ...(mapping.clip.transform?.scale
        ? { scale: Ratio.reduced(BigInt(mapping.clip.transform.scale[0]), BigInt(mapping.clip.transform.scale[1])).toString() }
        : {}),
      ...(mapping.clip.transform?.opacity
        ? { opacity: Ratio.reducedExact(mapping.clip.transform.opacity[0] as number, mapping.clip.transform.opacity[1] as number).toString() }
        : {}),
      ...(mapping.clip.transform?.anchor
        ? { anchor: Ratio.reducedExact(mapping.clip.transform.anchor[0] as number, mapping.clip.transform.anchor[1] as number).toString() }
        : {}),
    });
  }
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "graphic") continue;
    for (const layer of track.layers) {
      const frames = halfOpen(BigInt(layer.frames[0]), BigInt(layer.frames[1]), `图层 ${layer.id} 的区间`);
      if (frames.end <= range.start || frames.start >= range.end) continue;
      layers.push({
        kind: "graphic",
        id: layer.id,
        order: layer.order,
        opacity: Ratio.reducedExact(layer.opacity[0] as number, layer.opacity[1] as number).toString(),
        anchor: Ratio.reducedExact(layer.anchor[0] as number, layer.anchor[1] as number).toString(),
        transformOrder: layer.transformOrder,
        ...(layer.source
          ? {
              frames: [Number(frames.start), Number(frames.end)] as const,
              source: {
                assetId: layer.source.assetId,
                ...(layer.source.sourceBounds
                  ? { sourceBounds: layer.source.sourceBounds.map(Number) as [number, number, number, number] }
                  : {}),
              },
            }
          : {}),
      });
    }
  }
  // Stacking order is explicit and stable: lower order first, then by id.
  layers.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const captions: CaptionOp[] = [];
  if (options.burnCaptions !== false) {
    for (const track of snapshot.sequence.tracks) {
      if (track.kind !== "caption") continue;
      for (const cue of track.cues) {
        const frames = halfOpen(BigInt(cue.frames[0]), BigInt(cue.frames[1]), `字幕 ${cue.id} 的区间`);
        if (frames.end <= range.start || frames.start >= range.end) continue;
        captions.push({
          id: cue.id,
          text: cue.text,
          fontId: cue.fontId,
          frames: [Number(frames.start), Number(frames.end)],
        });
      }
    }
  }

  const grid = sampleGrid(snapshot);
  const audio: AudioOp[] = [];
  for (const mapping of mappings) {
    const output = mapping.output;
    if (output.end <= range.start || output.start >= range.end) continue;
    const asset = mapping.asset;
    if (!asset.audioRate) continue;
    const from = output.start > range.start ? output.start : range.start;
    const to = output.end < range.end ? output.end : range.end;
    const timeBase = Ratio.reduced(asset.videoTimeBase![0] as number, asset.videoTimeBase![1] as number);
    // Source samples come from the source's own rate, output samples from the
    // sequence's rate. Resampling never changes which source samples are used.
    const sourceFrom = mapping.reverse
      ? mapping.source.end - (to - mapping.output.start) * mapping.step.num / mapping.step.den
      : mapping.source.start + (from - mapping.output.start) * mapping.step.num / mapping.step.den;
    const sourceTo = mapping.reverse
      ? mapping.source.end - (from - mapping.output.start) * mapping.step.num / mapping.step.den
      : mapping.source.start + (to - mapping.output.start) * mapping.step.num / mapping.step.den;
    const perTick = Ratio.of(BigInt(asset.audioRate) * timeBase.num, timeBase.den);
    audio.push({
      clipId: mapping.clip.id,
      assetId: asset.id,
      sourceSamples: [
        perTick.scale(sourceFrom).round().toString(),
        perTick.scale(sourceTo).round().toString(),
      ],
      outputSamples: [grid.sampleAt(from).toString(), grid.sampleAt(to).toString()],
      // An asset that did not record its channel count is one channel: a
      // project must not leave the executor to probe the file for something
      // the snapshot is supposed to state.
      sourceChannels: asset.audioChannels ?? 1,
      ...(mapping.clip.gain
        ? { gain: Ratio.reducedExact(mapping.clip.gain[0] as number, mapping.clip.gain[1] as number).toString() }
        : {}),
    });
  }

  const sampleRange: [string, string] = [grid.sampleAt(range.start).toString(), grid.sampleAt(range.end).toString()];
  const withoutDigest = {
    frames: [Number(range.start), Number(range.end)] as const,
    profile: options.profile,
    encoding: options.encoding,
    frameSources,
    layers,
    captions,
    audio,
    sampleRange,
  };
  return { ...withoutDigest, digest: sha256Bytes(canonicalBytes(withoutDigest)) };
}

/** The frame sources of a plan, indexed by output frame. */
export function sourceTable(renderPlan: RenderPlan): Map<number, FrameSource> {
  return new Map(renderPlan.frameSources.map(entry => [entry.frame, entry]));
}

/** Where an output frame sits in its source, for a caller that wants to verify. */
export function sourcePositionOf(mapping: ClipMapping, offset: bigint): Ratio {
  const advance = mapping.step.scale(offset);
  return mapping.reverse ? Ratio.of(mapping.source.end).sub(advance) : Ratio.of(mapping.source.start).add(advance);
}
