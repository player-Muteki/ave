/**
 * Time mapping between sequence frames, source ticks and audio samples.
 *
 * Two rules govern everything here:
 *
 * 1. A source frame is chosen by asking which source frame covers the moment
 *    the output frame shows, never by multiplying an average frame rate by
 *    seconds.
 * 2. Audio positions are computed from the absolute output frame, so two
 *    adjacent segments that meet at a frame also meet at exactly one sample.
 */
import { ModelError, Ratio, halfOpen, contains, type HalfOpen } from "./exact.js";
import { PresentationIndex, type Coverage } from "./presentation.js";
import type { Snapshot, Clip, Track, Asset } from "./model.js";

/** How one clip maps source time onto output time. */
export interface ClipMapping {
  readonly clip: Clip;
  readonly asset: Asset;
  /** Source interval in the asset's time base. */
  readonly source: HalfOpen;
  /** Output interval in sequence frames. */
  readonly output: HalfOpen;
  /** The user's retime ratio; it does not include time-base conversion. */
  readonly speed: Ratio;
  /** Exact source ticks advanced by one output frame, including time base. */
  readonly step: Ratio;
  readonly reverse: boolean;
}

/**
 * An exact source interval. Both ends are ratios because a slowed-down or
 * fractional-speed clip can land between source ticks.
 */
export interface SourceRange {
  readonly start: Ratio;
  readonly end: Ratio;
}

export interface ResolvedFrame {
  readonly kind: "frame";
  readonly frame: number;
  readonly clipId: string;
  readonly assetId: string;
  /** Index of the source frame in presentation order. */
  readonly sourceFrame: number;
  /** The exact source position this output frame starts at. */
  readonly sourcePosition: Ratio;
  /** Half-open source interval this output frame occupies. */
  readonly sourceRange: SourceRange;
}

export type FrameResolution =
  | ResolvedFrame
  | { readonly kind: "uncovered"; readonly frame: number; readonly reason: string }
  | { readonly kind: "outOfRange"; readonly frame: number; readonly reason: string };

function clipsOf(snapshot: Snapshot): Clip[] {
  return snapshot.sequence.tracks.flatMap(track => (track.kind === "linked-av" ? track.clips : []));
}

function assetOf(snapshot: Snapshot, id: string): Asset {
  const asset = snapshot.assets.find(a => a.id === id);
  if (!asset) throw new ModelError("ASSET_NOT_FOUND", `素材 ${id} 不存在`);
  return asset;
}

/** Every clip with its resolved time mapping, in output order. */
export function clipMappings(snapshot: Snapshot): ClipMapping[] {
  const clips = clipsOf(snapshot);
  return clips
    .map(clip => {
      const asset = assetOf(snapshot, clip.assetId);
      const speed = clip.speed
        ? Ratio.reduced(clip.speed[0], clip.speed[1])
        : Ratio.of(1);
      if (!asset.videoTimeBase) {
        throw new ModelError("INVALID_ARGUMENT", `素材 ${asset.id} 缺少 videoTimeBase，无法解释源时间`);
      }
      const timeBase = Ratio.reduced(asset.videoTimeBase[0], asset.videoTimeBase[1]);
      const fps = Ratio.reduced(snapshot.sequence.fps[0], snapshot.sequence.fps[1]);
      // One output frame lasts fps.den/fps.num seconds. Convert that duration
      // to the asset's ticks, then apply the user's retime exactly.
      const conversion = Ratio.of(fps.den * timeBase.den, fps.num * timeBase.num);
      const step = speed.mul(conversion);
      return {
        clip,
        asset,
        source: halfOpen(BigInt(clip.sourcePts[0]), BigInt(clip.sourcePts[1]), `片段 ${clip.id} 的源区间`),
        output: halfOpen(BigInt(clip.frames[0]), BigInt(clip.frames[1]), `片段 ${clip.id} 的输出区间`),
        speed,
        step,
        reverse: clip.reverse === true,
      };
    })
    .sort((a, b) => (a.output.start < b.output.start ? -1 : a.output.start > b.output.start ? 1 : 0));
}

/** The output frame count of a sequence. */
export function sequenceFrames(snapshot: Snapshot): bigint {
  let end = 0n;
  for (const track of snapshot.sequence.tracks) {
    if (track.kind === "linked-av") {
      for (const clip of track.clips) end = end > BigInt(clip.frames[1]) ? end : BigInt(clip.frames[1]);
    } else if (track.kind === "caption") {
      for (const cue of track.cues) end = end > BigInt(cue.frames[1]) ? end : BigInt(cue.frames[1]);
    } else {
      for (const layer of track.layers) end = end > BigInt(layer.frames[1]) ? end : BigInt(layer.frames[1]);
    }
  }
  return end;
}

/**
 * The source interval one output frame occupies.
 *
 * Forward at speed 1, output frame k advances by the exact sequence-frame
 * duration converted into source ticks. Reversed, the interval runs backwards
 * from the exclusive end, so output frame 0 shows the last source interval.
 */
export function sourceRangeAt(mapping: ClipMapping, offset: bigint): SourceRange {
  const step = mapping.step;
  const advance = step.scale(offset);
  if (mapping.reverse) {
    const top = Ratio.of(mapping.source.end).sub(advance);
    return { start: top.sub(step), end: top };
  }
  const start = Ratio.of(mapping.source.start).add(advance);
  return { start, end: start.add(step) };
}

/**
 * Resolve one output frame to the source frame it shows.
 *
 * @param indexes presentation index per asset id, in presentation order
 */
export function resolveFrame(
  snapshot: Snapshot,
  frame: bigint,
  indexes: ReadonlyMap<string, PresentationIndex>,
): FrameResolution {
  const total = sequenceFrames(snapshot);
  if (frame < 0n || frame >= total) {
    return {
      kind: "outOfRange",
      frame: Number(frame),
      reason: `成片帧 ${frame.toString()} 超出 [0,${total.toString()})`,
    };
  }
  const mapping = clipMappings(snapshot).find(m => contains(m.output, frame));
  if (!mapping) {
    return {
      kind: "uncovered",
      frame: Number(frame),
      reason: `成片帧 ${frame.toString()} 没有片段覆盖`,
    };
  }
  const index = indexes.get(mapping.asset.id);
  if (!index) {
    throw new ModelError("INVALID_ARGUMENT", `素材 ${mapping.asset.id} 缺少呈现索引`);
  }
  const offset = frame - mapping.output.start;
  const range = sourceRangeAt(mapping, offset);
  // The frame is chosen by the source frame covering the left edge of the
  // interval this output frame shows.
  const coverage: Coverage = index.coverAt(range.start);
  if (coverage.kind !== "frame") {
    return { kind: "uncovered", frame: Number(frame), reason: coverage.reason };
  }
  return {
    kind: "frame",
    frame: Number(frame),
    clipId: mapping.clip.id,
    assetId: mapping.asset.id,
    sourceFrame: coverage.index,
    sourcePosition: range.start,
    sourceRange: range,
  };
}

/** Every output frame, resolved in order. */
export function resolveAll(
  snapshot: Snapshot,
  indexes: ReadonlyMap<string, PresentationIndex>,
): FrameResolution[] {
  const total = sequenceFrames(snapshot);
  const result: FrameResolution[] = [];
  for (let frame = 0n; frame < total; frame++) result.push(resolveFrame(snapshot, frame, indexes));
  return result;
}

/** The output frames where one clip ends and the next begins. */
export function cutPoints(snapshot: Snapshot): bigint[] {
  const mappings = clipMappings(snapshot);
  const cuts = new Set<bigint>();
  for (let i = 1; i < mappings.length; i++) {
    const previous = mappings[i - 1]!;
    const current = mappings[i]!;
    if (previous.output.end === current.output.start) cuts.add(current.output.start);
  }
  return [...cuts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The cut points adjacent to an output frame, if any. */
export function adjacentCuts(snapshot: Snapshot, frame: bigint): { before?: bigint; after?: bigint } {
  const cuts = cutPoints(snapshot);
  let before: bigint | undefined;
  let after: bigint | undefined;
  for (const cut of cuts) {
    if (cut <= frame) before = cut;
    if (cut > frame && after === undefined) after = cut;
  }
  return { before, after };
}

/** Which clips show any part of a given source interval of an asset. */
export function clipsUsingSource(snapshot: Snapshot, assetId: string, source: HalfOpen): ClipMapping[] {
  return clipMappings(snapshot).filter(
    m => m.asset.id === assetId && m.source.start < source.end && source.start < m.source.end,
  );
}

/** The exact output position of one source tick inside a clip. */
export function outputPositionOf(mapping: ClipMapping, sourceTick: bigint): Ratio {
  const offset = Ratio.of(sourceTick - mapping.source.start).div(mapping.step);
  return mapping.reverse
    ? Ratio.of(mapping.output.end).sub(offset)
    : Ratio.of(mapping.output.start).add(offset);
}

/** The output position of a source interval inside one clip, if it is inside it. */
export function outputRangeOf(mapping: ClipMapping, source: HalfOpen): HalfOpen | undefined {
  if (source.start < mapping.source.start || source.end > mapping.source.end) return undefined;
  const start = outputPositionOf(mapping, mapping.reverse ? source.end : source.start);
  const end = outputPositionOf(mapping, mapping.reverse ? source.start : source.end);
  if (start.den !== 1n || end.den !== 1n) {
    throw new ModelError(
      "CAPABILITY_UNAVAILABLE",
      `片段 ${mapping.clip.id} 的内容锚点落在输出帧之间（${start.toString()}–${end.toString()}），不能猜测取整`,
    );
  }
  return halfOpen(start.num, end.num, `片段 ${mapping.clip.id} 中源区间的输出位置`);
}

/**
 * Audio sample boundaries.
 *
 * A boundary is computed from the absolute output frame, never by accumulating
 * a rounded per-frame value, so two adjacent segments meeting at a frame meet
 * at exactly one sample.
 */
export class SampleGrid {
  readonly samplesPerFrame: Ratio;

  constructor(fps: Ratio, audioRate: bigint | number) {
    this.samplesPerFrame = Ratio.of(BigInt(audioRate) * fps.den, fps.num);
  }

  /** The sample index where an output frame starts. */
  sampleAt(frame: bigint | number): bigint {
    return this.samplesPerFrame.scale(frame).round();
  }

  /** The half-open sample interval an output frame range occupies. */
  range(frames: HalfOpen): HalfOpen {
    const start = this.sampleAt(frames.start);
    const end = this.sampleAt(frames.end);
    return halfOpen(start, end, "采样区间");
  }

  get isExact(): boolean {
    return this.samplesPerFrame.isInteger;
  }
}

/** The sample grid of a snapshot's sequence. */
export function sampleGrid(snapshot: Snapshot): SampleGrid {
  const fps = Ratio.reduced(snapshot.sequence.fps[0] as number, snapshot.sequence.fps[1] as number);
  return new SampleGrid(fps, snapshot.sequence.audioRate);
}

/**
 * The source sample interval of a clip range, computed in the source's own
 * rate. Resampling never changes which source samples a clip range covers.
 */
export function sourceSampleRange(source: HalfOpen, sourceRate: bigint | number, sourceTimeBase: Ratio): HalfOpen {
  const perTick = Ratio.of(BigInt(sourceRate) * sourceTimeBase.num, sourceTimeBase.den);
  const start = perTick.scale(source.start).round();
  const end = perTick.scale(source.end).round();
  return halfOpen(start, end, "源采样区间");
}

/** Caption cues visible at an output frame. Half-open, so boundaries are exact. */
export function captionsAt(snapshot: Snapshot, frame: bigint): { id: string; trackId: string }[] {
  const result: { id: string; trackId: string }[] = [];
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "caption") continue;
    for (const cue of track.cues) {
      const range = halfOpen(BigInt(cue.frames[0]), BigInt(cue.frames[1]), `字幕 ${cue.id} 的区间`);
      if (contains(range, frame)) result.push({ id: cue.id, trackId: track.id });
    }
  }
  return result;
}

/** Graphic layers visible at an output frame, in explicit stacking order. */
export function layersAt(snapshot: Snapshot, frame: bigint): { id: string; order: number }[] {
  const result: { id: string; order: number }[] = [];
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "graphic") continue;
    for (const layer of track.layers) {
      const range = halfOpen(BigInt(layer.frames[0]), BigInt(layer.frames[1]), `图层 ${layer.id} 的区间`);
      if (contains(range, frame)) result.push({ id: layer.id, order: layer.order });
    }
  }
  return result.sort((a, b) => a.order - b.order);
}

/** Markers whose range covers an output frame. */
export function markersAt(snapshot: Snapshot, frame: bigint): { id: string; name: string }[] {
  return snapshot.markers
    .filter(marker => {
      const range = halfOpen(BigInt(marker.frames[0]), BigInt(marker.frames[1]), `标记 ${marker.id} 的区间`);
      return contains(range, frame);
    })
    .map(marker => ({ id: marker.id, name: marker.name }));
}

/** Every marker, in output order. */
export function markersOf(snapshot: Snapshot): { id: string; name: string; frames: readonly [number | string, number | string]; note?: string }[] {
  return [...snapshot.markers]
    .sort((a, b) => (BigInt(a.frames[0]) < BigInt(b.frames[0]) ? -1 : BigInt(a.frames[0]) > BigInt(b.frames[0]) ? 1 : 0))
    .map(marker => ({
      id: marker.id,
      name: marker.name,
      frames: marker.frames,
      ...(marker.note ? { note: marker.note } : {}),
    }));
}

/** Every track of a snapshot, typed. */
export function tracksOf(snapshot: Snapshot): Track[] {
  return snapshot.sequence.tracks;
}
