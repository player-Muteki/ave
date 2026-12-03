import { createHash } from "node:crypto";
import {
  EditingDocumentSchema, EditingOperationSchema, addEditingTime, editingProgramRanges, editingTime, editorFailure,
  type EditingDocument, type EditingOperation, type EditPlanDraftV1, type Rational, type TimeRange,
} from "@ave/contracts";
import { assertEditablePlan, assertEditingCandidate, editingDiff } from "./editing-document.js";
import { assertPositiveRange, rationalCompare } from "./rational.js";

type Trim = EditPlanDraftV1["trimOperations"][number];
const zero = { num: "0", den: "1" };
const one = { num: "1", den: "1" };
const sub = (a: Rational, b: Rational) => addEditingTime(a, b, -1);
const times = (a: Rational, b: Rational) => editingTime(BigInt(a.num) * BigInt(b.num), BigInt(a.den) * BigInt(b.den));
const over = (a: Rational, b: Rational) => editingTime(BigInt(a.num) * BigInt(b.den), BigInt(a.den) * BigInt(b.num));
const end = (r: TimeRange) => addEditingTime(r.start, r.duration);
const fail = (reason: string): never => editorFailure("INVALID_ARGUMENT", reason);
const idFor = (kind: string, id: string) => kind + "-" + createHash("sha256").update(id).digest("hex").slice(0, 32);

function clipOf(draft: EditPlanDraftV1, id: string): Trim {
  return draft.trimOperations.find(op => op.clipId === id) ?? fail("找不到片段 " + id);
}
function newId(draft: EditPlanDraftV1, id: string) {
  if (draft.trimOperations.some(op => op.clipId === id)) fail("片段标识已存在：" + id);
}
function insert(draft: EditPlanDraftV1, clip: Trim, before?: string) {
  const trims = draft.trimOperations;
  if (before && clipOf(draft, before).trackId !== clip.trackId) fail("目标片段不在同一轨道。");
  const index = before ? trims.findIndex(op => op.clipId === before) : trims.findLastIndex(op => op.trackId === clip.trackId) + 1;
  trims.splice(index, 0, clip);
}

function clampFadesToDuration(op: { fadeIn?: Rational; fadeOut?: Rational }, duration: Rational) {
  if (op.fadeIn && rationalCompare(op.fadeIn, duration) > 0) {
    op.fadeIn = structuredClone(duration);
  }
  if (op.fadeOut && rationalCompare(op.fadeOut, duration) > 0) {
    op.fadeOut = structuredClone(duration);
  }
  if (op.fadeIn && op.fadeOut) {
    const fadeSum = addEditingTime(op.fadeIn, op.fadeOut);
    if (rationalCompare(fadeSum, duration) > 0) {
      const remaining = sub(duration, op.fadeIn);
      if (rationalCompare(remaining, zero) > 0) {
        op.fadeOut = remaining;
      } else {
        delete op.fadeOut;
      }
    }
  }
}

/** Lay out record time per track, preserving relative caption timing on the dissolved program clock. */
function reflow(document: EditingDocument, oldPositions: Map<string, TimeRange>) {
  const { draft } = document;
  const cursors = new Map<string, Rational>();
  const orders = new Map<string, number>();
  const trimsByTrack = new Map<string, Trim[]>();
  for (const clip of draft.trimOperations) {
    const order = (orders.get(clip.trackId) ?? 0) + 1;
    const start = cursors.get(clip.trackId) ?? (clip.trackId === "v1" ? zero : clip.recordRange.start);
    clip.recordRange = { start, duration: clip.recordRange.duration };
    clip.order = String(order);
    orders.set(clip.trackId, order);
    cursors.set(clip.trackId, end(clip.recordRange));
    const list = trimsByTrack.get(clip.trackId) ?? [];
    list.push(clip);
    trimsByTrack.set(clip.trackId, list);
  }
  for (const op of [...draft.audioOperations, ...draft.transformOperations]) {
    const trim = clipOf(draft, op.clipId);
    op.recordRange = structuredClone(trim.recordRange);
    op.order = trim.order;
  }
  // Keep only transitions that still connect consecutive segments on the same track,
  // and synchronize their order with the left clip.
  draft.transitionOperations = draft.transitionOperations.filter(tr => {
    const left = draft.trimOperations.find(op => op.clipId === tr.leftClipId);
    const right = draft.trimOperations.find(op => op.clipId === tr.rightClipId);
    if (!left || !right || left.trackId !== right.trackId) return false;
    const trackClips = trimsByTrack.get(left.trackId) ?? [];
    const leftIdx = trackClips.indexOf(left);
    if (leftIdx < 0 || trackClips[leftIdx + 1] !== right) return false;
    tr.trackId = left.trackId;
    tr.order = left.order;
    tr.clipId = right.clipId;
    return true;
  });
  const positions = editingProgramRanges(document);
  for (const cue of draft.subtitleOperations) {
    const old = oldPositions.get(cue.clipId);
    if (!old) continue;
    const delta = sub(positions.get(cue.clipId)!.start, old.start);
    if (BigInt(delta.num) !== 0n) cue.range.start = addEditingTime(cue.range.start, delta);
  }
}

function split(document: EditingDocument, clip: Trim, at: Rational, rightId: string) {
  const { draft } = document;
  newId(draft, rightId);
  const start = editingProgramRanges(document).get(clip.clipId)!.start;
  const leftLength = sub(at, start), rightLength = sub(clip.recordRange.duration, leftLength);
  if (rationalCompare(leftLength, zero) <= 0 || rationalCompare(rightLength, zero) <= 0) fail("分割点必须位于片段内部。");
  const cues = draft.subtitleOperations.filter(cue => cue.clipId === clip.clipId);
  if (clip.reverse || clip.frameHold) fail("倒放或定帧片段可完整保留，但此处不能无损分割。");
  const right = structuredClone(clip);
  const consumed = times(leftLength, clip.speed ?? one);
  right.clipId = rightId;
  right.opId = idFor("split", rightId);
  right.recordRange = { start: addEditingTime(clip.recordRange.start, leftLength), duration: rightLength };
  right.sourceRange = { start: addEditingTime(clip.sourceRange.start, consumed), duration: sub(clip.sourceRange.duration, consumed) };
  clip.recordRange.duration = leftLength;
  clip.sourceRange.duration = consumed;
  delete clip.fadeOut;
  delete right.fadeIn;
  clampFadesToDuration(clip, leftLength);
  clampFadesToDuration(right, rightLength);
  draft.trimOperations.splice(draft.trimOperations.indexOf(clip) + 1, 0, right);
  for (const list of [draft.audioOperations, draft.transformOperations] as const) {
    const entry = list.find(op => op.clipId === clip.clipId);
    if (!entry) continue;
    const clone = structuredClone(entry);
    const headDuration = times(leftLength, clip.speed ?? one);
    clone.sourceRange = { start: addEditingTime(entry.sourceRange.start, headDuration), duration: sub(entry.sourceRange.duration, headDuration) };
    entry.sourceRange.duration = headDuration;
    clone.clipId = rightId;
    clone.opId = idFor("split-effect", entry.opId + "/" + rightId);
    clone.recordRange = structuredClone(right.recordRange);
    entry.recordRange = structuredClone(clip.recordRange);
    delete entry.fadeOut;
    delete clone.fadeIn;
    if ("gainMilli" in clone) {
      clampFadesToDuration(entry, leftLength);
      clampFadesToDuration(clone, rightLength);
      draft.audioOperations.push(clone);
    } else {
      draft.transformOperations.push(clone);
    }
  }
  for (const tr of draft.transitionOperations) if (tr.leftClipId === clip.clipId) tr.leftClipId = rightId;
  for (const cue of cues) if (rationalCompare(cue.range.start, at) >= 0) cue.clipId = rightId;
  document.splitSources.push({ clipId: rightId, parentClipId: clip.clipId });
}

function edit(document: EditingDocument, change: EditingOperation) {
  const { draft } = document;
  const positions = editingProgramRanges(document);
  switch (change.kind) {
    case "protect": {
      clipOf(draft, change.clipId);
      document.protectedClips = document.protectedClips.filter(op => op.clipId !== change.clipId);
      if (change.mode !== "none") document.protectedClips.push({ clipId: change.clipId, mode: change.mode });
      return;
    }
    case "lockTrack": {
      const tracks = [...draft.trimOperations, ...draft.audioOperations, ...draft.transformOperations, ...draft.subtitleOperations, ...draft.transitionOperations];
      if (change.locked && !tracks.some(op => op.trackId === change.trackId)) fail("找不到轨道 " + change.trackId);
      document.lockedTrackIds = document.lockedTrackIds.filter(id => id !== change.trackId);
      if (change.locked) document.lockedTrackIds.push(change.trackId);
      return;
    }
    case "insert": {
      newId(draft, change.clipId);
      assertPositiveRange(change.sourceRange, "INVALID_ARGUMENT");
      insert(draft, { opId: idFor("trim", change.clipId), clipId: change.clipId, trackId: "v1", order: "1",
        source: change.source, sourceRange: change.sourceRange, recordRange: { start: zero, duration: change.sourceRange.duration } }, change.beforeClipId);
      break;
    }
    case "remove": {
      clipOf(draft, change.clipId);
      draft.trimOperations = draft.trimOperations.filter(op => op.clipId !== change.clipId);
      draft.audioOperations = draft.audioOperations.filter(op => op.clipId !== change.clipId);
      draft.transformOperations = draft.transformOperations.filter(op => op.clipId !== change.clipId);
      draft.subtitleOperations = draft.subtitleOperations.filter(op => op.clipId !== change.clipId);
      draft.transitionOperations = draft.transitionOperations.filter(op => op.leftClipId !== change.clipId && op.rightClipId !== change.clipId);
      document.protectedClips = document.protectedClips.filter(op => op.clipId !== change.clipId);
      document.splitSources = document.splitSources.filter(op => op.clipId !== change.clipId && op.parentClipId !== change.clipId);
      break;
    }
    case "trim": {
      assertPositiveRange(change.sourceRange, "INVALID_ARGUMENT");
      const clip = clipOf(draft, change.clipId);
      const delta = sub(change.sourceRange.start, clip.sourceRange.start);
      const length = over(change.sourceRange.duration, clip.speed ?? one);
      for (const op of draft.audioOperations.filter(op => op.clipId === clip.clipId)) {
        op.sourceRange = { start: addEditingTime(op.sourceRange.start, delta), duration: change.sourceRange.duration };
        clampFadesToDuration(op, length);
      }
      for (const op of draft.transformOperations.filter(op => op.clipId === clip.clipId)) {
        op.sourceRange = { start: addEditingTime(op.sourceRange.start, delta), duration: length };
      }
      clip.sourceRange = change.sourceRange;
      clip.recordRange = { start: clip.recordRange.start, duration: length };
      clampFadesToDuration(clip, length);
      break;
    }
    case "move": {
      const clip = clipOf(draft, change.clipId);
      if (change.beforeClipId === change.clipId) return;
      draft.trimOperations.splice(draft.trimOperations.indexOf(clip), 1);
      insert(draft, clip, change.beforeClipId);
      break;
    }
    case "split":
      split(document, clipOf(draft, change.clipId), change.at, change.newClipId);
      break;
    case "audio": {
      const clip = clipOf(draft, change.clipId);
      const old = draft.audioOperations.find(op => op.clipId === clip.clipId);
      if (old) Object.assign(old, { source: change.source, gainMilli: change.gainMilli, mute: change.mute });
      else draft.audioOperations.push({ clipId: clip.clipId, opId: idFor("gain", clip.clipId), trackId: clip.trackId,
        order: clip.order, sourceRange: structuredClone(clip.sourceRange), recordRange: structuredClone(clip.recordRange),
        source: change.source, gainMilli: change.gainMilli, mute: change.mute });
      return;
    }
    case "subtitle": {
      clipOf(draft, change.clipId);
      assertPositiveRange(change.range, "INVALID_ARGUMENT");
      const old = draft.subtitleOperations.find(op => op.cueId === change.cueId);
      if (old) {
        Object.assign(old, { text: change.text, clipId: change.clipId, range: change.range, mode: change.mode ?? old.mode });
        if (change.style) old.style = change.style;
      } else draft.subtitleOperations.push({ opId: idFor("cue", change.cueId), trackId: "s1", order: String(draft.subtitleOperations.length + 1),
        cueId: change.cueId, clipId: change.clipId, text: change.text, range: change.range, mode: change.mode ?? "burn-in",
        ...(change.style ? {style: change.style} : {}) });
      return;
    }
    case "removeSubtitle": {
      const cue = draft.subtitleOperations.find(op => op.cueId === change.cueId) ?? fail("找不到字幕 " + change.cueId);
      draft.subtitleOperations.splice(draft.subtitleOperations.indexOf(cue), 1);
      return;
    }
    case "transition": {
      const left = clipOf(draft, change.leftClipId);
      clipOf(draft, change.rightClipId);
      const old = draft.transitionOperations.find(op => op.leftClipId === left.clipId && op.rightClipId === change.rightClipId);
      if (old) {
        old.kind = change.look;
        old.duration = change.duration;
        if (change.audioCurve) old.audioCurve = change.audioCurve;
      } else draft.transitionOperations.push({ opId: idFor("transition", change.leftClipId + "/" + change.rightClipId),
        trackId: left.trackId, order: left.order, clipId: change.rightClipId, leftClipId: change.leftClipId,
        rightClipId: change.rightClipId, kind: change.look, duration: change.duration,
        ...(change.audioCurve ? { audioCurve: change.audioCurve } : {}) });
      break;
    }
    case "removeTransition": {
      const tr = draft.transitionOperations.find(op => op.leftClipId === change.leftClipId && op.rightClipId === change.rightClipId)
        ?? fail("找不到指定的转场。");
      draft.transitionOperations.splice(draft.transitionOperations.indexOf(tr), 1);
      break;
    }
  }
  reflow(document, positions);
}

export function applyEditingPatches(document: EditingDocument, operations: readonly EditingOperation[]): EditingDocument {
  const result = EditingDocumentSchema.parse(document);
  const manual = new Set(result.manualClipIds);
  for (const op of operations) {
    const before = structuredClone(result);
    const operation = EditingOperationSchema.parse(op);
    edit(result, operation);
    if (operation.kind !== "protect" && operation.kind !== "lockTrack") {
      if (before.protectedClips.length || before.lockedTrackIds.length) assertEditingCandidate(before, result, { clipIds: [] });
      for (const diff of editingDiff(before, result)) if (diff.clipId) manual.add(diff.clipId);
    }
  }
  assertEditablePlan(result.draft);
  result.manualClipIds = result.draft.trimOperations.map(op => op.clipId).filter(id => manual.has(id));
  return EditingDocumentSchema.parse(result);
}
