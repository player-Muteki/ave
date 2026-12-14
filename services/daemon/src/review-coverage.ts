import { editorFailure, type FrameRange, type Revision, type Timeline } from "@ave/contracts";

/** Each cut, newly exposed region or effect can be checked using any
 * representative frames the reviewer chooses. Ranges are half open. */
export function affectedRegions(before: Revision, after: Revision): FrameRange[] {
  const length = after.timeline.frames;
  if (!length) return [];
  const regions = new Map<string, FrameRange>();
  const add = (first: number, last: number) => {
    const start = Math.max(0, Math.min(first, length - 1));
    const end = Math.max(start + 1, Math.min(length, last));
    regions.set(start + "/" + end, { start, end });
  };
  const atCut = (at: number) => add(at - 1, at + 1);
  const oldClips = new Map(before.timeline.tracks.flatMap(track =>
    track.clips.map(clip => [clip.id, { clip, track: track.id }] as const)));
  for (const track of after.timeline.tracks) for (const clip of track.clips) {
    const prior = oldClips.get(clip.id);
    oldClips.delete(clip.id);
    if (!prior) {
      add(clip.start, clip.end);
      continue;
    }
    const old = prior.clip;
    if (old.signature === clip.signature && prior.track === track.id) continue;
    if (old.start === clip.start && old.end !== clip.end) atCut(clip.end);
    else if (old.end === clip.end && old.start !== clip.start) atCut(clip.start);
    else {
      add(clip.start, clip.end);
      if (old.end <= clip.start || old.start >= clip.end) add(old.start, old.end);
    }
  }
  for (const { clip } of oldClips.values()) add(clip.start, clip.end);
  const oldLabels = new Map(before.annotations.map(item => [item.key, item]));
  for (const item of after.annotations) {
    const old = oldLabels.get(item.key);
    oldLabels.delete(item.key);
    if (!item.key.startsWith("marker/") && old?.signature !== item.signature) add(item.start, item.end);
  }
  for (const item of oldLabels.values()) {
    if (!item.key.startsWith("marker/")) add(item.start, item.end);
  }
  if (!regions.size) add(0, length);
  return [...regions.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function uncovered(regions: FrameRange[], seen: number[]): FrameRange[] {
  const frames = [...seen].sort((a, b) => a - b);
  let index = 0;
  return regions.filter(({ start, end }) => {
    while (index < frames.length && frames[index] < start) index++;
    return index === frames.length || frames[index] >= end;
  });
}

// A default sheet is local to the next unreviewed change. Preserve all
// explicitly requested frames, even when they are far apart. An explicit
// range takes priority in the caller.
export function previewWindow(timeline: Timeline, focus?: FrameRange, requested?: number[]): FrameRange | undefined {
  const { frames, fps } = timeline;
  if (requested) {
    if (!requested.length) editorFailure("INVALID_ARGUMENT", "请指定要回看的帧");
    let start = frames, end = 0;
    for (const frame of requested) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= frames)
        editorFailure("INVALID_ARGUMENT", "回看帧编号超出时间线");
      start = Math.min(start, frame);
      end = Math.max(end, frame + 1);
    }
    focus = { start, end };
  }
  if (!focus) return;
  const context = Math.ceil(fps.num / (2 * fps.den));
  const start = Math.max(0, focus.start - context);
  const end = Math.min(frames, focus.end + context);
  return start || end !== frames ? { start, end } : undefined;
}

export function sampleReview(range: FrameRange, targets: FrameRange[]) {
  const stride = Math.max(1, Math.ceil((range.end - range.start) / 12));
  const frames = new Set<number>([range.end - 1]);
  for (let i = range.start; i < range.end; i += stride) frames.add(i);
  for (const target of targets) {
    const a = Math.max(target.start, range.start), b = Math.min(target.end, range.end);
    if (a < b) {
      frames.add(a);
      frames.add(Math.floor((a + b) / 2));
      frames.add(b - 1);
    }
  }
  return [...frames].sort((a, b) => a - b);
}
