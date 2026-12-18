/**
 * Object invariants a parsed snapshot must satisfy before it can be evaluated.
 *
 * These checks are structural: identity, reachability, acyclicity, track
 * geometry and dependency completeness. Time mapping is not checked here,
 * because it needs the source presentation index, which is derived data.
 */
import { ModelError, Ratio, halfOpen, overlaps, type HalfOpen } from "./exact.js";
import type { Snapshot, Track, Clip, CaptionCue, GraphicLayer } from "./model.js";

function assertUnique(ids: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new ModelError("INVALID_ARGUMENT", `${what} ${id} 重复`);
    seen.add(id);
  }
}

function toHalfOpen(range: readonly [number | string, number | string], what: string): HalfOpen {
  return halfOpen(BigInt(range[0]), BigInt(range[1]), what);
}

/** Clip intervals on one track must not overlap. Cross-track order is explicit. */
function checkTrackGeometry(track: Track): void {
  const ranges: { id: string; range: HalfOpen }[] = [];
  if (track.kind === "linked-av") {
    for (const clip of track.clips as Clip[]) {
      ranges.push({ id: clip.id, range: toHalfOpen(clip.frames, `片段 ${clip.id} 的输出区间`) });
      // A clip's source and output intervals must have the same length unless a
      // time mapping changes it; with no mapping they must match exactly.
      const source = toHalfOpen(clip.sourcePts, `片段 ${clip.id} 的源区间`);
      const output = toHalfOpen(clip.frames, `片段 ${clip.id} 的输出区间`);
      const mapped = clip.speed !== undefined || clip.reverse === true;
      if (!mapped && source.end - source.start !== output.end - output.start) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `片段 ${clip.id} 的源区间与输出区间长度不同，但没有显式的时间映射`,
        );
      }
      if (clip.speed !== undefined) {
        // A clip with a speed must consume its source interval exactly:
        // outputFrames * speed == sourceTicks, compared without division so a
        // fractional step is never truncated into agreement.
        const speed = Ratio.reduced(clip.speed[0] as number, clip.speed[1] as number);
        const sourceLength = source.end - source.start;
        const outputLength = output.end - output.start;
        if (outputLength * speed.num !== sourceLength * speed.den) {
          throw new ModelError(
            "INVALID_ARGUMENT",
            `片段 ${clip.id} 的变速 ${speed.toString()} 无法整除其源区间：` +
              `源 ${sourceLength.toString()} tick 需要 ${(sourceLength * speed.den).toString()}/${speed.num.toString()} ` +
              `输出帧，实际为 ${outputLength.toString()} 帧；变速片段必须恰好用尽源区间`,
          );
        }
      }
    }
  } else if (track.kind === "caption") {
    for (const cue of track.cues as CaptionCue[]) {
      ranges.push({ id: cue.id, range: toHalfOpen(cue.frames, `字幕 ${cue.id} 的区间`) });
    }
  } else {
    for (const layer of track.layers as GraphicLayer[]) {
      ranges.push({ id: layer.id, range: toHalfOpen(layer.frames, `图层 ${layer.id} 的区间`) });
    }
  }
  // Implicit overlap on one track is refused: there is no composition rule yet.
  const sorted = [...ranges].sort((a, b) => (a.range.start < b.range.start ? -1 : a.range.start > b.range.start ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]!;
    const current = sorted[i]!;
    if (overlaps(previous.range, current.range)) {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `同轨片段 ${previous.id} [${previous.range.start.toString()},${previous.range.end.toString()}) 与 ` +
          `${current.id} [${current.range.start.toString()},${current.range.end.toString()}) 隐式重叠；` +
          "首版拒绝隐式重叠，跨轨顺序必须显式保存",
      );
    }
  }
}

export function checkInvariants(snapshot: Snapshot): void {
  const { assets, fonts, sequence, constraints, annotations, markers } = snapshot;

  assertUnique(assets.map(a => a.id), "素材 ID");
  assertUnique(fonts.map(f => f.id), "字体 ID");
  assertUnique(sequence.tracks.map(t => t.id), "轨道 ID");
  // A constraint is identified by its kind and subject. Only explicit labels
  // are checked for uniqueness, so the documented shape without an id parses.
  assertUnique(constraints.flatMap(c => (c.id === undefined ? [] : [c.id])), "约束 ID");
  assertUnique(annotations.map(a => a.id), "批注 ID");
  assertUnique(markers.map(m => m.id), "标记 ID");

  const assetIds = new Set(assets.map(a => a.id));
  const fontIds = new Set(fonts.map(f => f.id));
  const clipIds = new Set<string>();
  const cueIds = new Set<string>();
  const layerIds = new Set<string>();

  for (const track of sequence.tracks) {
    if (track.kind === "linked-av") {
      assertUnique(track.clips.map(c => c.id), "片段 ID");
      for (const clip of track.clips) {
        if (clipIds.has(clip.id)) throw new ModelError("INVALID_ARGUMENT", `片段 ID ${clip.id} 跨轨重复`);
        clipIds.add(clip.id);
        if (!assetIds.has(clip.assetId)) {
          throw new ModelError("ASSET_NOT_FOUND", `片段 ${clip.id} 引用的素材 ${clip.assetId} 不存在`);
        }
        if (clip.transform?.opacity !== undefined) {
          const opacity = Ratio.reduced(clip.transform.opacity[0] as number, clip.transform.opacity[1] as number);
          if (opacity.compare(Ratio.of(0)) < 0 || opacity.compare(Ratio.of(1)) > 0) {
            throw new ModelError("INVALID_ARGUMENT", `片段 ${clip.id} 的不透明度超出 [0,1]`);
          }
        }
        const asset = assets.find(a => a.id === clip.assetId)!;
        if (!asset.videoTimeBase) {
          throw new ModelError("INVALID_ARGUMENT", `素材 ${asset.id} 缺少 videoTimeBase，无法解释源时间`);
        }
        // The declared time base must be a reduced positive ratio.
        Ratio.reduced(asset.videoTimeBase[0] as number, asset.videoTimeBase[1] as number);
      }
    } else if (track.kind === "caption") {
      assertUnique(track.cues.map(c => c.id), "字幕 ID");
      for (const cue of track.cues) {
        if (cueIds.has(cue.id)) throw new ModelError("INVALID_ARGUMENT", `字幕 ID ${cue.id} 跨轨重复`);
        cueIds.add(cue.id);
        if (!fontIds.has(cue.fontId)) {
          // Report the specific dependency: never silently substitute a font.
          throw new ModelError(
            "ASSET_NOT_FOUND",
            `字幕 ${cue.id} 引用的字体 ${cue.fontId} 不存在；字体缺失应报告具体依赖，不允许静默换字体交付`,
          );
        }
      }
    } else {
      assertUnique(track.layers.map(l => l.id), "图层 ID");
      for (const layer of track.layers) {
        if (layerIds.has(layer.id)) throw new ModelError("INVALID_ARGUMENT", `图层 ID ${layer.id} 跨轨重复`);
        layerIds.add(layer.id);
        if (layer.source && !assetIds.has(layer.source.assetId)) {
          // A layer that names a missing asset would render nothing and say
          // nothing about why.
          throw new ModelError("ASSET_NOT_FOUND", `图层 ${layer.id} 引用的素材 ${layer.source.assetId} 不存在`);
        }
        const opacity = Ratio.reduced(layer.opacity[0] as number, layer.opacity[1] as number);
        if (opacity.compare(Ratio.of(0)) < 0 || opacity.compare(Ratio.of(1)) > 0) {
          throw new ModelError("INVALID_ARGUMENT", `图层 ${layer.id} 的不透明度超出 [0,1]`);
        }
        const steps = layer.transformOrder;
        if (new Set(steps).size !== steps.length) {
          throw new ModelError(
            "INVALID_ARGUMENT",
            `图层 ${layer.id} 的变换顺序重复了步骤；每一步最多出现一次`,
          );
        }
      }
    }
    checkTrackGeometry(track);
  }

  // Sequence frame rate must be a reduced positive ratio.
  Ratio.reduced(sequence.fps[0] as number, sequence.fps[1] as number);

  // Split lineage.
  //
  // A split replaces its parent with two children, so the parent is normally no
  // longer in the snapshot. The lineage is a historical record, not a live
  // reference: it must be self-consistent and traceable, but the parent need
  // not still exist. What must never happen is a cycle, which would make the
  // history impossible to resolve.
  const clipsById = new Map(
    sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : [])).map(clip => [clip.id, clip] as const),
  );
  const lineageOf = new Map<string, string>();
  for (const clip of clipsById.values()) {
    const lineage = clip.split;
    if (!lineage) continue;
    if (lineage.parentId === clip.id) {
      throw new ModelError("INVALID_ARGUMENT", `片段 ${clip.id} 的分割父片段不能是自身`);
    }
    lineageOf.set(clip.id, lineage.parentId);
    const parentSource = toHalfOpen(lineage.parentSourcePts, `父片段 ${lineage.parentId} 的源区间`);
    // The recorded parent interval must be a real interval.
    toHalfOpen(lineage.parentFrames, `父片段 ${lineage.parentId} 的输出区间`);
    const cut = BigInt(lineage.atSourcePts);
    if (cut <= parentSource.start || cut >= parentSource.end) {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `片段 ${clip.id} 的分割点 ${cut.toString()} 不在父片段源区间 ` +
          `[${parentSource.start.toString()},${parentSource.end.toString()}) 内部`,
      );
    }
    // The child's source interval must lie inside the parent's recorded interval.
    const childSource = toHalfOpen(clip.sourcePts, `片段 ${clip.id} 的源区间`);
    if (childSource.start < parentSource.start || childSource.end > parentSource.end) {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `片段 ${clip.id} 的源区间超出父片段 ${lineage.parentId} 分割时的源区间`,
      );
    }
    // A child keeps either the head or the tail of its parent, bounded by the cut.
    const keepsHead = childSource.start === parentSource.start && childSource.end === cut;
    const keepsTail = childSource.start === cut && childSource.end === parentSource.end;
    if (!keepsHead && !keepsTail) {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `片段 ${clip.id} 既不是父片段 ${lineage.parentId} 的开头也不是结尾；` +
          `分割结果必须以分割点 ${cut.toString()} 为界并与父区间对应`,
      );
    }
  }

  // The lineage graph must be acyclic. A cycle would make the recorded history
  // impossible to resolve, so it is refused even though no capability covers it.
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: readonly string[]): void => {
    const current = state.get(id);
    if (current === "done") return;
    if (current === "visiting") {
      throw new ModelError(
        "INVALID_ARGUMENT",
        `分割血缘存在环：${[...trail, id].join(" -> ")}；引用必须无环`,
      );
    }
    state.set(id, "visiting");
    const parent = lineageOf.get(id);
    if (parent) visit(parent, [...trail, id]);
    state.set(id, "done");
  };
  for (const id of lineageOf.keys()) visit(id, []);

  for (const constraint of constraints) {
    if (constraint.kind === "lockTransform" || constraint.kind === "protectContent") {
      if (!clipIds.has(constraint.clipId)) {
        throw new ModelError("INVALID_ARGUMENT", `约束 ${constraint.id} 引用的片段 ${constraint.clipId} 不存在`);
      }
    }
    if (constraint.kind === "protectContent") {
      const clip = sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []))
        .find(c => c.id === constraint.clipId)!;
      const source = toHalfOpen(clip.sourcePts, `片段 ${clip.id} 的源区间`);
      const guarded = toHalfOpen(constraint.sourcePts, `约束 ${constraint.id} 的保护范围`);
      if (guarded.start < source.start || guarded.end > source.end) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `约束 ${constraint.id} 的保护范围超出片段 ${clip.id} 的源区间`,
        );
      }
    }
  }

  const programEnd = sequence.tracks.reduce((end, track) => {
    if (track.kind === "linked-av") {
      for (const clip of track.clips) {
        const clipEnd = BigInt(clip.frames[1]);
        if (clipEnd > end) end = clipEnd;
      }
    } else if (track.kind === "caption") {
      for (const cue of track.cues) {
        const cueEnd = BigInt(cue.frames[1]);
        if (cueEnd > end) end = cueEnd;
      }
    } else {
      for (const layer of track.layers) {
        const layerEnd = BigInt(layer.frames[1]);
        if (layerEnd > end) end = layerEnd;
      }
    }
    return end;
  }, 0n);
  for (const marker of markers) {
    const range = toHalfOpen(marker.frames, `标记 ${marker.id} 的区间`);
    if (range.end > programEnd) {
      // A marker beyond the program would point at nothing.
      throw new ModelError(
        "INVALID_ARGUMENT",
        `标记 ${marker.id} 的区间 [${range.start.toString()},${range.end.toString()}) 超出成片 ${programEnd.toString()} 帧`,
      );
    }
  }

  for (const annotation of annotations) {
    if (!clipIds.has(annotation.anchor.clipId)) {
      // The anchored clip is gone: report that the note needs relocation
      // rather than guessing a new binding.
      throw new ModelError(
        "NEEDS_RECONCILIATION",
        `批注 ${annotation.id} 锚定的片段 ${annotation.anchor.clipId} 不存在；` +
          "失去对应关系时显示需要重新定位，不得猜测绑定",
      );
    }
  }

  // Layer order must be explicit and unique within the graphic track.
  const orders = sequence.tracks.flatMap(t => (t.kind === "graphic" ? t.layers.map(l => l.order) : []));
  assertUnique(orders.map(String), "图层顺序");
}
