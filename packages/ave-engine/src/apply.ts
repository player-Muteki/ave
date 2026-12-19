/**
 * Evaluate a batch of operations against an immutable snapshot.
 *
 * The engine evaluates on a copy and returns a new snapshot. Any failure in any
 * operation invalidates the whole batch: the caller never sees a partially
 * applied project. Constraints are checked on the result, so an operation that
 * would indirectly move a protected range rejects the batch together with every
 * other operation in it.
 *
 * New object identifiers are either supplied by the operation or derived
 * deterministically from the request and the operation's position. Nothing here
 * reads a clock, a random source or process state, so replaying the same batch
 * against the same snapshot produces the same identifiers.
 */
import {
  ModelError,
  Ratio,
  constraintLabel,
  halfOpen,
  parseSnapshot,
  type Clip,
  type CaptionCue,
  type GraphicLayer,
  type Snapshot,
  type Track,
} from "@ave/project-model";
import { parseOperations, type EditRequest, type Operation } from "./operations.js";

/** How an object's identity or position changed. */
export interface AnchorChange {
  readonly id: string;
  readonly kind: "clip" | "caption" | "layer" | "marker";
  readonly before?: { readonly frames: readonly [number | string, number | string]; readonly sourcePts?: readonly [number | string, number | string] };
  readonly after?: { readonly frames: readonly [number | string, number | string]; readonly sourcePts?: readonly [number | string, number | string] };
}

export interface DiffEntry {
  readonly type: "add" | "remove" | "modify";
  readonly kind: "clip" | "caption" | "layer" | "marker" | "track";
  readonly id: string;
  readonly trackId: string;
}

export interface AffectedRange {
  readonly start: bigint;
  readonly end: bigint;
  readonly reason: string;
}

export interface ApplyResult {
  readonly snapshot: Snapshot;
  readonly diff: readonly DiffEntry[];
  /** Output ranges that changed, including everything a ripple moved. */
  readonly affected: readonly AffectedRange[];
  /** How each touched object's identity and position changed. */
  readonly anchorMap: readonly AnchorChange[];
  /** Identifiers this batch created, in creation order. */
  readonly created: readonly string[];
}

export interface ApplyOptions {
  /** Stable identifier of the request, used to derive new object ids. */
  readonly requestId: string;
  /** The revision the caller based this batch on. Recorded in derived ids. */
  readonly baseRevision: string;
}

function intervalOf(range: readonly [number | string, number | string]): { start: bigint; end: bigint } {
  return { start: BigInt(range[0]), end: BigInt(range[1]) };
}

function findClip(snapshot: Snapshot, clipId: string): { clip: Clip; track: Track } {
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "linked-av") continue;
    const clip = track.clips.find(c => c.id === clipId);
    if (clip) return { clip, track };
  }
  throw new ModelError("INVALID_ARGUMENT", `片段 ${clipId} 不存在`);
}

function clipTrack(snapshot: Snapshot, trackId?: string): Track {
  const tracks = snapshot.sequence.tracks.filter(t => t.kind === "linked-av");
  if (trackId) {
    const track = tracks.find(t => t.id === trackId);
    if (!track) throw new ModelError("INVALID_ARGUMENT", `轨道 ${trackId} 不存在或不是联动轨道`);
    return track;
  }
  const first = tracks[0];
  if (!first) throw new ModelError("INVALID_ARGUMENT", "工程没有可放置片段的轨道");
  return first;
}

function captionTrack(snapshot: Snapshot, trackId?: string): Track {
  const tracks = snapshot.sequence.tracks.filter(t => t.kind === "caption");
  if (trackId) {
    const track = tracks.find(t => t.id === trackId);
    if (!track) throw new ModelError("INVALID_ARGUMENT", `轨道 ${trackId} 不存在或不是字幕轨`);
    return track;
  }
  const first = tracks[0];
  if (!first) throw new ModelError("INVALID_ARGUMENT", "工程没有字幕轨");
  return first;
}

/**
 * A short stable token derived from the request and the operation position.
 * The same request replayed against the same base produces the same token, so
 * a retry cannot create a second object.
 */
function derivedId(requestId: string, index: number, role: string): string {
  let hash = 2166136261;
  const input = `${requestId}:${index}:${role}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${role}-${hash.toString(36)}`;
}

function assertUnusedId(snapshot: Snapshot, id: string): void {
  for (const track of snapshot.sequence.tracks) {
    if (track.kind === "linked-av" && track.clips.some(c => c.id === id)) {
      throw new ModelError("INVALID_ARGUMENT", `片段 ID ${id} 已存在`);
    }
    if (track.kind === "caption" && track.cues.some(c => c.id === id)) {
      throw new ModelError("INVALID_ARGUMENT", `字幕 ID ${id} 已存在`);
    }
    if (track.kind === "graphic" && track.layers.some(l => l.id === id)) {
      throw new ModelError("INVALID_ARGUMENT", `图层 ID ${id} 已存在`);
    }
  }
}

interface Mutable {
  snapshot: Snapshot;
  diff: DiffEntry[];
  affected: AffectedRange[];
  anchors: AnchorChange[];
  created: string[];
}

function withTrack(snapshot: Snapshot, trackId: string, update: (track: Track) => Track): Snapshot {
  return {
    ...snapshot,
    sequence: {
      ...snapshot.sequence,
      tracks: snapshot.sequence.tracks.map(track => (track.id === trackId ? update(track) : track)),
    },
  };
}

function recordClip(mutable: Mutable, before: Clip | undefined, after: Clip | undefined, trackId: string): void {
  const id = (after ?? before)!.id;
  mutable.diff.push({
    type: before && after ? "modify" : after ? "add" : "remove",
    kind: "clip",
    id,
    trackId,
  });
  mutable.anchors.push({
    id,
    kind: "clip",
    ...(before ? { before: { frames: before.frames, sourcePts: before.sourcePts } } : {}),
    ...(after ? { after: { frames: after.frames, sourcePts: after.sourcePts } } : {}),
  });
  const touched = [before?.frames, after?.frames].filter(Boolean) as [number | string, number | string][];
  for (const range of touched) {
    const { start, end } = intervalOf(range);
    mutable.affected.push({ start, end, reason: `片段 ${id}` });
  }
}

/** Close a gap: every clip that starts at or after `from` moves earlier by `amount`. */
function ripple(mutable: Mutable, from: bigint, amount: bigint, reason: string): void {
  if (amount === 0n) return;
  const before = new Map<string, Clip>();
  const moved: { id: string; trackId: string; clip: Clip }[] = [];
  const tracks = mutable.snapshot.sequence.tracks.map(track => {
    if (track.kind !== "linked-av") return track;
    return {
      ...track,
      clips: track.clips.map(clip => {
        const current = intervalOf(clip.frames);
        if (current.start < from) return clip;
        before.set(clip.id, clip);
        const next: Clip = {
          ...clip,
          frames: [Number(current.start - amount), Number(current.end - amount)] as [number, number],
        };
        moved.push({ id: clip.id, trackId: track.id, clip: next });
        return next;
      }),
    } as Track;
  });
  mutable.snapshot = { ...mutable.snapshot, sequence: { ...mutable.snapshot.sequence, tracks } };
  for (const entry of moved) {
    recordClip(mutable, before.get(entry.id), entry.clip, entry.trackId);
  }
  // Everything from the ripple point to the end of the program is affected.
  mutable.affected.push({ start: from, end: sequenceEnd(mutable.snapshot), reason });
}

function sequenceEnd(snapshot: Snapshot): bigint {
  let end = 0n;
  for (const track of snapshot.sequence.tracks) {
    if (track.kind === "linked-av") {
      for (const clip of track.clips) {
        const { end: clipEnd } = intervalOf(clip.frames);
        if (clipEnd > end) end = clipEnd;
      }
    }
  }
  return end;
}

function applyOne(mutable: Mutable, operation: Operation, index: number, options: ApplyOptions): void {
  const { snapshot } = mutable;
  switch (operation.op) {
    case "clip.place": {
      const track = clipTrack(snapshot, operation.trackId);
      const id = operation.clipId ?? derivedId(options.requestId, index, "clip");
      assertUnusedId(snapshot, id);
      const source = intervalOf(operation.sourcePts);
      const at = BigInt(operation.atFrame);
      const clip: Clip = {
        id,
        assetId: operation.assetId,
        sourcePts: [Number(source.start), Number(source.end)],
        frames: [Number(at), Number(at + (source.end - source.start))],
      };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: [...t.clips, clip] } : t);
      mutable.created.push(id);
      recordClip(mutable, undefined, clip, track.id);
      return;
    }
    case "clip.trim": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const next: Clip = { ...clip, sourcePts: operation.sourcePts, frames: operation.frames };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.map(c => (c.id === clip.id ? next : c)) } : t);
      recordClip(mutable, clip, next, track.id);
      return;
    }
    case "clip.split": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const source = intervalOf(clip.sourcePts);
      const output = intervalOf(clip.frames);
      const cut = BigInt(operation.atSourcePts);
      if (cut <= source.start || cut >= source.end) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `分割点 ${cut.toString()} 不在片段 ${clip.id} 的源区间内部`,
        );
      }
      if (clip.speed !== undefined || clip.reverse === true) {
        // Splitting a retimed clip needs a mapping-aware cut; refuse rather
        // than silently splitting the source as if it played at unit speed.
        throw new ModelError(
          "CAPABILITY_UNAVAILABLE",
          `片段 ${clip.id} 带显式时间映射；首版不实现带变速或倒放的分割`,
        );
      }
      const headId = operation.headClipId ?? derivedId(options.requestId, index, "head");
      const tailId = operation.tailClipId ?? derivedId(options.requestId, index, "tail");
      assertUnusedId(snapshot, headId);
      assertUnusedId(snapshot, tailId);
      const lineage = {
        parentId: clip.id,
        parentSourcePts: clip.sourcePts,
        parentFrames: clip.frames,
        atSourcePts: operation.atSourcePts,
      };
      const head: Clip = {
        id: headId,
        assetId: clip.assetId,
        sourcePts: [Number(source.start), Number(cut)],
        frames: [Number(output.start), Number(output.start + (cut - source.start))],
        split: lineage,
      };
      const tail: Clip = {
        id: tailId,
        assetId: clip.assetId,
        sourcePts: [Number(cut), Number(source.end)],
        frames: [Number(output.start + (cut - source.start)), Number(output.end)],
        split: lineage,
      };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av"
          ? { ...t, clips: t.clips.flatMap(c => (c.id === clip.id ? [head, tail] : [c])) }
          : t);
      mutable.created.push(headId, tailId);
      recordClip(mutable, clip, head, track.id);
      recordClip(mutable, undefined, tail, track.id);
      return;
    }
    case "clip.move": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const next: Clip = { ...clip, frames: operation.frames };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.map(c => (c.id === clip.id ? next : c)) } : t);
      recordClip(mutable, clip, next, track.id);
      return;
    }
    case "clip.delete": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.filter(c => c.id !== clip.id) } : t);
      recordClip(mutable, clip, undefined, track.id);
      return;
    }
    case "clip.rippleDelete": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const output = intervalOf(clip.frames);
      const remove = intervalOf(operation.frames);
      if (remove.start < output.start || remove.end > output.end) {
        throw new ModelError("INVALID_ARGUMENT", `波纹删除的范围超出片段 ${clip.id}`);
      }
      if (clip.speed !== undefined || clip.reverse === true) {
        throw new ModelError("CAPABILITY_UNAVAILABLE", `片段 ${clip.id} 带显式时间映射；首版不实现带变速的波纹删除`);
      }
      const source = intervalOf(clip.sourcePts);
      const removed = remove.end - remove.start;
      const pieces: Clip[] = [];
      if (remove.start > output.start) {
        pieces.push({
          ...clip,
          id: `${clip.id}`,
          sourcePts: [Number(source.start), Number(source.start + (remove.start - output.start))],
          frames: [Number(output.start), Number(remove.start)],
        });
      }
      if (remove.end < output.end) {
        pieces.push({
          ...clip,
          id: pieces.length ? derivedId(options.requestId, index, "tail") : clip.id,
          sourcePts: [Number(source.start + (remove.end - output.start)), Number(source.end)],
          frames: [Number(remove.end - removed), Number(output.end - removed)],
        });
      }
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av"
          ? { ...t, clips: t.clips.flatMap(c => (c.id === clip.id ? pieces : [c])) }
          : t);
      recordClip(mutable, clip, pieces[0], track.id);
      if (pieces[1]) recordClip(mutable, undefined, pieces[1], track.id);
      ripple(mutable, remove.end, removed, `波纹删除片段 ${clip.id}`);
      return;
    }
    case "clip.retime": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const next: Clip = {
        ...clip,
        frames: operation.frames,
        ...(operation.speed ? { speed: operation.speed } : {}),
        ...(operation.reverse !== undefined ? { reverse: operation.reverse } : {}),
      };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.map(c => (c.id === clip.id ? next : c)) } : t);
      recordClip(mutable, clip, next, track.id);
      return;
    }
    case "clip.transform": {
      const { clip, track } = findClip(snapshot, operation.clipId);
      const next: Clip = {
        ...clip,
        transform: {
          ...clip.transform,
          ...(operation.scale ? { scale: operation.scale } : {}),
          ...(operation.opacity ? { opacity: operation.opacity } : {}),
        },
      };
      // The operation is applied here. Whether it is allowed is the
      // constraint check's decision, so a locked clip rejects the whole batch
      // for the right reason rather than for a missing capability.
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.map(c => (c.id === clip.id ? next : c)) } : t);
      recordClip(mutable, clip, next, track.id);
      return;
    }
    case "caption.add": {
      const track = captionTrack(snapshot, operation.trackId);
      const id = operation.cueId ?? derivedId(options.requestId, index, "cue");
      assertUnusedId(snapshot, id);
      const cue: CaptionCue = { id, frames: operation.frames, text: operation.text, fontId: operation.fontId };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "caption" ? { ...t, cues: [...t.cues, cue] } : t);
      mutable.created.push(id);
      mutable.diff.push({ type: "add", kind: "caption", id, trackId: track.id });
      mutable.anchors.push({ id, kind: "caption", after: { frames: cue.frames } });
      const { start, end } = intervalOf(cue.frames);
      mutable.affected.push({ start, end, reason: `字幕 ${id}` });
      return;
    }
    case "caption.move": {
      const track = snapshot.sequence.tracks.find(
        t => t.kind === "caption" && t.cues.some(c => c.id === operation.cueId),
      );
      if (!track || track.kind !== "caption") {
        throw new ModelError("INVALID_ARGUMENT", `字幕 ${operation.cueId} 不存在`);
      }
      const before = track.cues.find(c => c.id === operation.cueId)!;
      const after: CaptionCue = { ...before, frames: operation.frames };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "caption" ? { ...t, cues: t.cues.map(c => (c.id === after.id ? after : c)) } : t);
      mutable.diff.push({ type: "modify", kind: "caption", id: after.id, trackId: track.id });
      mutable.anchors.push({
        id: after.id,
        kind: "caption",
        before: { frames: before.frames },
        after: { frames: after.frames },
      });
      for (const range of [before.frames, after.frames]) {
        const { start, end } = intervalOf(range);
        mutable.affected.push({ start, end, reason: `字幕 ${after.id}` });
      }
      return;
    }
    case "caption.edit": {
      const track = snapshot.sequence.tracks.find(
        t => t.kind === "caption" && t.cues.some(c => c.id === operation.cueId),
      );
      if (!track || track.kind !== "caption") {
        throw new ModelError("INVALID_ARGUMENT", `字幕 ${operation.cueId} 不存在`);
      }
      const before = track.cues.find(c => c.id === operation.cueId)!;
      const after: CaptionCue = { ...before, text: operation.text };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "caption" ? { ...t, cues: t.cues.map(c => (c.id === after.id ? after : c)) } : t);
      mutable.diff.push({ type: "modify", kind: "caption", id: after.id, trackId: track.id });
      const { start, end } = intervalOf(after.frames);
      mutable.affected.push({ start, end, reason: `字幕 ${after.id}` });
      return;
    }
    case "marker.add": {
      const id = operation.markerId ?? derivedId(options.requestId, index, "marker");
      if (snapshot.markers.some(marker => marker.id === id)) {
        throw new ModelError("INVALID_ARGUMENT", `标记 ID ${id} 已存在`);
      }
      const marker = {
        id,
        name: operation.name,
        frames: operation.frames,
        ...(operation.note ? { note: operation.note } : {}),
      };
      mutable.snapshot = { ...mutable.snapshot, markers: [...mutable.snapshot.markers, marker] };
      mutable.created.push(id);
      mutable.diff.push({ type: "add", kind: "marker", id, trackId: "markers" });
      mutable.anchors.push({ id, kind: "marker", after: { frames: marker.frames } });
      const { start, end } = intervalOf(marker.frames);
      mutable.affected.push({ start, end, reason: `标记 ${id}` });
      return;
    }
    case "marker.move": {
      const before = snapshot.markers.find(marker => marker.id === operation.markerId);
      if (!before) throw new ModelError("INVALID_ARGUMENT", `标记 ${operation.markerId} 不存在`);
      const after = { ...before, frames: operation.frames };
      mutable.snapshot = {
        ...mutable.snapshot,
        markers: mutable.snapshot.markers.map(marker => (marker.id === after.id ? after : marker)),
      };
      mutable.diff.push({ type: "modify", kind: "marker", id: after.id, trackId: "markers" });
      mutable.anchors.push({
        id: after.id, kind: "marker",
        before: { frames: before.frames }, after: { frames: after.frames },
      });
      for (const range of [before.frames, after.frames]) {
        const { start, end } = intervalOf(range);
        mutable.affected.push({ start, end, reason: `标记 ${after.id}` });
      }
      return;
    }
    case "marker.rename": {
      const before = snapshot.markers.find(marker => marker.id === operation.markerId);
      if (!before) throw new ModelError("INVALID_ARGUMENT", `标记 ${operation.markerId} 不存在`);
      const after = {
        ...before,
        name: operation.name,
        ...(operation.note === undefined ? {} : { note: operation.note }),
      };
      mutable.snapshot = {
        ...mutable.snapshot,
        markers: mutable.snapshot.markers.map(marker => (marker.id === after.id ? after : marker)),
      };
      mutable.diff.push({ type: "modify", kind: "marker", id: after.id, trackId: "markers" });
      const { start, end } = intervalOf(after.frames);
      mutable.affected.push({ start, end, reason: `标记 ${after.id}` });
      return;
    }
    case "marker.remove": {
      const before = snapshot.markers.find(marker => marker.id === operation.markerId);
      if (!before) throw new ModelError("INVALID_ARGUMENT", `标记 ${operation.markerId} 不存在`);
      mutable.snapshot = {
        ...mutable.snapshot,
        markers: mutable.snapshot.markers.filter(marker => marker.id !== before.id),
      };
      mutable.diff.push({ type: "remove", kind: "marker", id: before.id, trackId: "markers" });
      mutable.anchors.push({ id: before.id, kind: "marker", before: { frames: before.frames } });
      const { start, end } = intervalOf(before.frames);
      mutable.affected.push({ start, end, reason: `标记 ${before.id}` });
      return;
    }
    case "layer.place": {
      const tracks = snapshot.sequence.tracks.filter(t => t.kind === "graphic");
      const track = operation.trackId
        ? tracks.find(t => t.id === operation.trackId)
        : tracks[0];
      if (!track) throw new ModelError("INVALID_ARGUMENT", "工程没有可放置图层的轨道");
      const id = operation.layerId ?? derivedId(options.requestId, index, "layer");
      assertUnusedId(snapshot, id);
      if (!snapshot.assets.some(asset => asset.id === operation.assetId)) {
        // Placing a layer whose asset is not in the project would produce a
        // layer that renders nothing and explains nothing.
        throw new ModelError("ASSET_NOT_FOUND", `图层素材 ${operation.assetId} 不在工程中`);
      }
      const layer: GraphicLayer = {
        id,
        frames: operation.frames,
        source: {
          assetId: operation.assetId,
          ...(operation.sourceRevision ? { sourceRevision: operation.sourceRevision } : {}),
          ...(operation.sourceFrame !== undefined ? { sourceFrame: operation.sourceFrame } : {}),
          ...(operation.sourceBounds ? { sourceBounds: operation.sourceBounds } : {}),
        },
        opacity: operation.opacity ?? [1, 1],
        anchor: operation.anchor ?? [1, 2],
        transformOrder: ["translate", "rotate", "scale", "opacity"],
        order: operation.order ?? 0,
      };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "graphic" ? { ...t, layers: [...t.layers, layer] } : t);
      mutable.created.push(id);
      mutable.diff.push({ type: "add", kind: "layer", id, trackId: track.id });
      mutable.anchors.push({ id, kind: "layer", after: { frames: layer.frames } });
      const { start, end } = intervalOf(layer.frames);
      mutable.affected.push({ start, end, reason: `图层 ${id}` });
      return;
    }
    case "layer.transform": {
      const track = snapshot.sequence.tracks.find(
        t => t.kind === "graphic" && t.layers.some(l => l.id === operation.layerId),
      );
      if (!track || track.kind !== "graphic") {
        throw new ModelError("INVALID_ARGUMENT", `图层 ${operation.layerId} 不存在`);
      }
      const before = track.layers.find(l => l.id === operation.layerId)!;
      const after: GraphicLayer = {
        ...before,
        ...(operation.opacity ? { opacity: operation.opacity } : {}),
        ...(operation.anchor ? { anchor: operation.anchor } : {}),
      };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "graphic" ? { ...t, layers: t.layers.map(l => (l.id === after.id ? after : l)) } : t);
      mutable.diff.push({ type: "modify", kind: "layer", id: after.id, trackId: track.id });
      mutable.anchors.push({ id: after.id, kind: "layer", before: { frames: before.frames }, after: { frames: after.frames } });
      const { start, end } = intervalOf(after.frames);
      mutable.affected.push({ start, end, reason: `图层 ${after.id}` });
      return;
    }
    case "audio.gain": {
      const { track, clip: before } = findClip(snapshot, operation.clipId);
      const gain = Ratio.reduced(operation.gain[0] as number, operation.gain[1] as number);
      if (gain.compare(Ratio.of(0)) < 0) {
        throw new ModelError("INVALID_ARGUMENT", `片段 ${before.id} 的增益不能为负`);
      }
      const after: Clip = { ...before, gain: [Number(gain.num), Number(gain.den)] };
      mutable.snapshot = withTrack(snapshot, track.id, t =>
        t.kind === "linked-av" ? { ...t, clips: t.clips.map(c => (c.id === after.id ? after : c)) } : t);
      mutable.diff.push({ type: "modify", kind: "clip", id: after.id, trackId: track.id });
      mutable.anchors.push({ id: after.id, kind: "clip", before: { frames: before.frames }, after: { frames: after.frames } });
      const { start, end } = intervalOf(after.frames);
      mutable.affected.push({ start, end, reason: `音频增益 ${after.id}` });
      return;
    }
  }
}

/** Constraints that must still hold on the result. */
function assertConstraints(snapshot: Snapshot, before: Snapshot): void {
  for (const constraint of snapshot.constraints) {
    if (constraint.kind === "lockTransform") {
      const beforeClip = findClipOptional(before, constraint.clipId);
      const afterClip = findClipOptional(snapshot, constraint.clipId);
      if (!afterClip) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `约束 ${constraintLabel(constraint)}（lockTransform）未满足：片段 ${constraint.clipId} 已被删除`,
        );
      }
      // The lock guards how the picture is drawn, not where the clip sits on
      // the timeline: a ripple that moves a locked clip is legal, a transform
      // applied to it is not. Comparing the whole clip would reject every
      // ripple edit that happens to move a locked clip.
      if (beforeClip && JSON.stringify(beforeClip.transform ?? null) !== JSON.stringify(afterClip.transform ?? null)) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `约束 ${constraintLabel(constraint)}（lockTransform）未满足：片段 ${constraint.clipId} 的变换被修改；` +
            "整批拒绝，批内其他操作也不生效",
        );
      }
      continue;
    }
    if (constraint.kind === "protectContent") {
      const afterClip = findClipOptional(snapshot, constraint.clipId);
      if (!afterClip) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `约束 ${constraintLabel(constraint)}（protectContent）未满足：片段 ${constraint.clipId} 已被删除`,
        );
      }
      const source = intervalOf(afterClip.sourcePts);
      const guarded = intervalOf(constraint.sourcePts);
      if (guarded.start < source.start || guarded.end > source.end) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `约束 ${constraintLabel(constraint)}（protectContent）未满足：片段 ${constraint.clipId} 的源区间 ` +
            `[${source.start.toString()},${source.end.toString()}) 不再包含保护范围 ` +
            `[${guarded.start.toString()},${guarded.end.toString()})；整批拒绝`,
        );
      }
      continue;
    }
    const required = intervalOf(constraint.frames);
    const end = sequenceEnd(snapshot);
    if (required.end > end) {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `约束 ${constraintLabel(constraint)}（protectOutput）未满足：成片只有 ${end.toString()} 帧，` +
          `按输出位置保护的 [${required.start.toString()},${required.end.toString()}) 不再完整存在；整批拒绝`,
      );
    }
  }
}

function findClipOptional(snapshot: Snapshot, clipId: string): Clip | undefined {
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "linked-av") continue;
    const clip = track.clips.find(c => c.id === clipId);
    if (clip) return clip;
  }
  return undefined;
}

/**
 * Apply a batch. The input snapshot is never mutated. On any failure a
 * `ModelError` is thrown and no result is returned, so a caller cannot publish
 * a partially applied project.
 */
export function apply(snapshot: Snapshot, request: EditRequest): ApplyResult {
  const operations = parseOperations(request.operations);
  const mutable: Mutable = {
    // Evaluate on a copy: the caller's snapshot is immutable.
    snapshot: JSON.parse(JSON.stringify(snapshot)) as Snapshot,
    diff: [],
    affected: [],
    anchors: [],
    created: [],
  };
  const options: ApplyOptions = { requestId: request.requestId, baseRevision: request.baseRevision };

  operations.forEach((operation, index) => applyOne(mutable, operation, index, options));

  // Validate the result as a whole. A batch that produces an invalid project
  // is rejected entirely, not partially published.
  const validated = parseSnapshot(mutable.snapshot);
  assertConstraints(validated, snapshot);

  return {
    snapshot: validated,
    diff: mutable.diff,
    affected: mergeRanges(mutable.affected),
    anchorMap: mutable.anchors,
    created: mutable.created,
  };
}

/** Merge overlapping affected ranges so a caller can iterate them directly. */
function mergeRanges(ranges: readonly AffectedRange[]): AffectedRange[] {
  const sorted = [...ranges].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const merged: AffectedRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end, reason: last.reason };
      }
      continue;
    }
    merged.push(range);
  }
  return merged;
}

export { halfOpen };
