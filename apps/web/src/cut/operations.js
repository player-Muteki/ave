/**
 * Turning a sidebar gesture into typed operations.
 *
 * A gesture is what the user did; an operation is what the engine understands.
 * The sidebar never sends a command string, and it never guesses a time: an
 * interval is a half-open [start, end) pair of frame numbers.
 */

/**
 * A stable request id for a gesture, so a retry cannot submit it twice.
 *
 * The base revision is part of the key: the daemon refuses one request id
 * used for different bodies, and the same drag repeated over a newer head is
 * a different body, not a retry of the old one.
 */
export function canonicalOperationId(gesture) {
  const key = JSON.stringify([gesture.kind, gesture.id ?? "", gesture.start ?? "", gesture.end ?? "", gesture.text ?? "", gesture.base ?? ""]);
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `sidebar-${hash.toString(36)}`;
}

/** Move a caption to a new interval. */
export function moveCaption(cueId, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0) {
    throw new Error("字幕区间必须是非空的左闭右开帧区间");
  }
  return [{ op: "caption.move", cueId, frames: [start, end] }];
}

/**
 * A caption move as a sidebar gesture. The gesture is local until it is
 * released; `preview` is the local feedback shown while it is happening, in
 * whole frames like the operation itself.
 */
export function captionMoveGesture(cueId, start, end) {
  return {
    kind: "caption.move", id: cueId, start, end,
    operations: moveCaption(cueId, start, end),
    preview: { start, end },
  };
}

/** Move a caption interval by whole frames, keeping its length inside the timeline. */
export function clampedCaptionMove(frames, deltaFrames, durationFrames) {
  const [start, end] = frames;
  const length = end - start;
  const furthest = Math.max(0, durationFrames - length);
  const next = Math.max(0, Math.min(furthest, start + deltaFrames));
  return [next, next + length];
}

/** Convert a pointer drag in pixels to whole frames on a track of a given width. */
export function dragFrameDelta(dxPixels, trackWidthPixels, durationFrames) {
  if (!(trackWidthPixels > 0) || !Number.isFinite(dxPixels) || !Number.isFinite(durationFrames)) return 0;
  return Math.round(dxPixels / trackWidthPixels * durationFrames);
}

/** Change a caption's text without moving it. */
export function editCaption(cueId, text) {
  if (typeof text !== "string" || !text.length) throw new Error("字幕文本不能为空");
  return [{ op: "caption.edit", cueId, text }];
}

/** Add a caption over an interval. */
export function addCaption(start, end, text, fontId) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0) {
    throw new Error("字幕区间必须是非空的左闭右开帧区间");
  }
  if (typeof text !== "string" || !text.length) throw new Error("字幕文本不能为空");
  if (!fontId) throw new Error("字幕需要指定字体");
  return [{ op: "caption.add", frames: [start, end], text, fontId }];
}

/** Split a clip at a source position. */
export function splitClip(clipId, atSourcePts) {
  if (!Number.isInteger(atSourcePts) || atSourcePts < 0) throw new Error("分割点必须是源时间整数");
  return [{ op: "clip.split", clipId, atSourcePts }];
}

/** Move a clip to a new half-open frame interval. */
export function moveClip(clipId, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0) {
    throw new Error("片段区间必须是非空的左闭右开帧区间");
  }
  return [{ op: "clip.move", clipId, frames: [start, end] }];
}

/** Trim a clip's source and output half-open intervals. */
export function trimClip(clipId, sourceStart, sourceEnd, start, end) {
  if (!Number.isInteger(sourceStart) || !Number.isInteger(sourceEnd) || sourceEnd <= sourceStart || sourceStart < 0) {
    throw new Error("源区间必须是非空的左闭右开整数区间");
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0) {
    throw new Error("片段区间必须是非空的左闭右开帧区间");
  }
  return [{ op: "clip.trim", clipId, sourcePts: [sourceStart, sourceEnd], frames: [start, end] }];
}

/** Delete a clip. */
export function deleteClip(clipId) {
  return [{ op: "clip.delete", clipId }];
}
