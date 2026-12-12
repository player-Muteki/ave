import {
  AcceptedEditPlanSchema, EditPlanDraftV1Schema, EditingDocumentSchema, addEditingTime, editingProgramRanges,
  editingTime, editorFailure, type AcceptedEditPlan, type EditingDifference, type EditingDocument,
  type EditingScope, type EditPlanDraftV1, type Rational, type TimeRange,
} from "@ave/contracts";
import { assertRenderablePreview } from "./edit-graph.js";
import { canonicalJson } from "./hash.js";
import { assertPositiveRange, rationalCompare } from "./rational.js";

const zero: Rational = { num: "0", den: "1" };
const end = (range: TimeRange) => addEditingTime(range.start, range.duration);
const contains = (outer: TimeRange, inner: TimeRange) =>
  rationalCompare(outer.start, inner.start) <= 0 && rationalCompare(end(inner), end(outer)) <= 0;
const intersects = (a: TimeRange, b: TimeRange) =>
  rationalCompare(a.start, end(b)) < 0 && rationalCompare(b.start, end(a)) < 0;

function editableDraft(plan: EditPlanDraftV1 | AcceptedEditPlan): EditPlanDraftV1 {
  // Only the accepted envelope may be stripped. A newer effect or unknown envelope must fail closed.
  if ("planId" in plan) {
    const { deterministicBackendId, planId, revision, runId, idempotencyKey, planHash, status, ...draft } =
      AcceptedEditPlanSchema.parse(plan);
    return draft;
  }
  return EditPlanDraftV1Schema.parse(plan);
}

export function assertEditablePlan(draft: EditPlanDraftV1): void {
  if (draft.generationRequests.length) editorFailure("CAPABILITY_UNAVAILABLE", "对象生成方案需要专用审片工作流，原方案已保留。");
  assertRenderablePreview(draft);
  const main = draft.trimOperations.find(op => op.trackId === "v1");
  if (!main || rationalCompare(main.recordRange.start, zero) !== 0) {
    editorFailure("CAPABILITY_UNAVAILABLE", "共享主轨必须从节目零点开始。");
  }
  const cues = draft.subtitleOperations.map(op => op.cueId);
  if (new Set(cues).size !== cues.length) editorFailure("CAPABILITY_UNAVAILABLE", "字幕标识重复，无法唯一编辑。");
}

/** Preserve parentage when a proposal divides an existing shot into contiguous pieces
 * on both clocks. Reused footage elsewhere on the timeline has no implied ancestry. */
function splitLineage(draft: EditPlanDraftV1, base: EditingDocument) {
  const previous = new Map(base.draft.trimOperations.map(op=>[op.clipId,op]));
  const ids = new Set(draft.trimOperations.map(op=>op.clipId));
  const lineage = base.splitSources.filter(link=>ids.has(link.clipId));
  const trims = draft.trimOperations;
  for (const [i,left] of trims.entries()) {
    const parent = previous.get(left.clipId);
    if (!parent || parent.reverse || !same(left.source,parent.source) || left.trackId !== parent.trackId ||
        rationalCompare(left.sourceRange.start,parent.sourceRange.start) !== 0 ||
        rationalCompare(left.sourceRange.duration,parent.sourceRange.duration) >= 0) continue;
    const children: typeof lineage = [];
    let sourceEnd = end(left.sourceRange), recordEnd = end(left.recordRange);
    let recordDuration = left.recordRange.duration;
    for (const right of trims.slice(i+1)) {
      if (right.trackId !== left.trackId) continue;
      if (previous.has(right.clipId) || !same(right.source,parent.source) || right.reverse ||
          rationalCompare(right.sourceRange.start,sourceEnd) !== 0 ||
          rationalCompare(right.recordRange.start,recordEnd) !== 0) break;
      children.push({clipId:right.clipId,parentClipId:parent.clipId});
      sourceEnd = end(right.sourceRange); recordEnd = end(right.recordRange);
      recordDuration = addEditingTime(recordDuration,right.recordRange.duration);
      if (rationalCompare(sourceEnd,end(parent.sourceRange)) === 0 &&
          rationalCompare(recordDuration,parent.recordRange.duration) === 0) {
        lineage.push(...children);
        break;
      }
    }
  }
  return lineage;
}

export function planToEditingDocument(plan: EditPlanDraftV1 | AcceptedEditPlan, sequenceId: string, base?: EditingDocument): EditingDocument {
  const draft = editableDraft(plan);
  assertEditablePlan(draft);
  if (base && (sequenceId !== base.sequenceId || draft.projectId !== base.draft.projectId)) {
    editorFailure("INVALID_ARGUMENT", "方案的项目或序列与基础版本不符。");
  }
  const ids = new Set(draft.trimOperations.map(op => op.clipId));
  return EditingDocumentSchema.parse({
    schemaVersion: "ave.editing/v1", sequenceId, draft,
    protectedClips: base?.protectedClips.filter(op => ids.has(op.clipId)) ?? [],
    lockedTrackIds: base?.lockedTrackIds ?? [],
    manualClipIds: base?.manualClipIds.filter(id => ids.has(id)) ?? [],
    splitSources: base ? splitLineage(draft,base) : [],
  });
}

export function editingToPlan(document: EditingDocument, bindings?: { revision: string; manifestHash: string }): EditPlanDraftV1 {
  const draft = EditPlanDraftV1Schema.parse(document.draft);
  assertEditablePlan(draft);
  if (bindings) {
    draft.baseTimelineRevision = bindings.revision;
    draft.baseAssetManifestHash = bindings.manifestHash;
  }
  return draft;
}

/** Structural comparison uses exact normalized time, independent of JSON key order. */
function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (typeof record.num === "string" && typeof record.den === "string" && Object.keys(record).length === 2) {
    return editingTime(BigInt(record.num), BigInt(record.den));
  }
  return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined).map(([k, v]) => [k, normalized(v)]));
}
const same = (a: unknown, b: unknown) => canonicalJson(normalized(a)) === canonicalJson(normalized(b));
interface ClipView {
  trackId: string;
  range: TimeRange;
  fields: Record<string, unknown>;
  cues: EditPlanDraftV1["subtitleOperations"];
  trim: EditPlanDraftV1["trimOperations"][number];
  audio: EditPlanDraftV1["audioOperations"];
  transitions: EditPlanDraftV1["transitionOperations"];
  effectTracks: Record<string, string[]>;
}

/** Op ids are renderer instruction ids. Stable object identity lives in clipId/cueId. */
function clipViews(doc: EditingDocument): Map<string, ClipView> {
  const { draft } = doc;
  const ranges = editingProgramRanges(doc);
  const result = new Map<string, ClipView>();
  const cueOrder = new Map(draft.subtitleOperations.map((cue, i, list) => [
    cue.cueId, list.slice(0, i).filter(other => intersects(other.range, cue.range)).map(other => other.cueId),
  ]));
  for (const trim of draft.trimOperations) {
    const { clipId, opId, trackId, order, recordRange, source, sourceRange, pixelProgram, ...effects } = trim;
    // Repositioning a clip can change the picture itself when it reads the track clock.
    const usesTrackTime = pixelProgram && (pixelProgram.activeRange ||
      [pixelProgram.red, pixelProgram.green, pixelProgram.blue].some(expression => /\bt\b/.test(expression)));
    const range = ranges.get(clipId)!;
    const relativeStreamOp = (op: EditPlanDraftV1["trimOperations"][number]) => {
      const { opId, order, recordRange, ...data } = op;
      return { ...data, recordDuration: recordRange.duration, offset: addEditingTime(recordRange.start, trim.recordRange.start, -1) };
    };
    const audio = draft.audioOperations.filter(op => op.clipId === clipId);
    const transforms = draft.transformOperations.filter(op => op.clipId === clipId);
    const transitions = draft.transitionOperations.filter(op => op.leftClipId === clipId || op.rightClipId === clipId);
    const cues = draft.subtitleOperations.filter(op => op.clipId === clipId);
    result.set(clipId, { trackId, range, cues, trim, audio, transitions, effectTracks: {
        "音频": audio.map(op => op.trackId), "画面变换": transforms.map(op => op.trackId),
        "转场": transitions.map(op => op.trackId), "字幕": cues.map(op => op.trackId),
      },
      fields: {
        "轨道": trackId, "素材": source, "源区间": sourceRange, "时长": recordRange.duration, "镜头效果": effects,
        "画面效果": pixelProgram ? { program: pixelProgram, ...(usesTrackTime && { trackStart: recordRange.start }) } : null,
        "音频": audio.map(relativeStreamOp), "画面变换": transforms.map(relativeStreamOp),
        "转场": transitions.map(({ opId, order, ...data }) => data),
        "字幕": cues.map(({ opId, range: cue, ...data }) => ({
          ...data, relativeStart: addEditingTime(cue.start, range.start, -1), duration: cue.duration, layersBelow: cueOrder.get(data.cueId),
        })),
      },
    });
  }
  return result;
}

function sequenceSettings(draft: EditPlanDraftV1) {
  const { trimOperations, transformOperations, audioOperations, subtitleOperations, transitionOperations,
    intent, baseAssetManifestHash, baseTimelineRevision, ...settings } = draft;
  return settings;
}

interface Change {
  difference: EditingDifference;
  before?: ClipView;
  after?: ClipView;
  oldFootprint: TimeRange[];
  newFootprint: TimeRange[];
}

function changedCueRanges(before: ClipView | undefined, after: ClipView | undefined): TimeRange[] {
  const other = new Map(after?.cues.map(cue => [cue.cueId, cue]));
  return before?.cues.filter(cue => !same(cue, other.get(cue.cueId))).map(cue => cue.range) ?? [];
}

// Effects use the track's pre-transition clock. Selection and protection use programme time.
function pixelEffectRanges(view: ClipView | undefined): TimeRange[] {
  const program = view?.trim.pixelProgram;
  if (!view || !program) return [];
  if (!program.activeRange) return [view.range];
  const clip = view.trim.recordRange;
  const window = program.activeRange;
  const start = rationalCompare(clip.start, window.start) > 0 ? clip.start : window.start;
  const clipEnd = end(clip), windowEnd = end(window);
  const stop = rationalCompare(clipEnd, windowEnd) < 0 ? clipEnd : windowEnd;
  if (rationalCompare(start, stop) >= 0) return [];
  return [{
    start: addEditingTime(view.range.start, addEditingTime(start, clip.start, -1)),
    duration: addEditingTime(stop, start, -1),
  }];
}

function displayTime(value: Rational) {
  const seconds = Number(value.num) / Number(value.den);
  return Number.isFinite(seconds) ? seconds.toFixed(3).replace(/\.?0+$/, "") + "s" : value.num + "/" + value.den + "s";
}

function describeChange(fields: string[], before?: ClipView, after?: ClipView): string {
  const segment = (r: TimeRange) => displayTime(r.start) + "–" + displayTime(end(r));
  const location = (view: ClipView) => view.trim.source.assetId + " " + segment(view.trim.sourceRange);
  if (!before || !after) return (after ? "加入 " : "移除 ") + location((after ?? before)!);
  const display = (view: ClipView, field: string) => {
    switch (field) {
      case "节目位置": return displayTime(view.range.start);
      case "时长": return displayTime(view.range.duration);
      case "源区间": return segment(view.trim.sourceRange);
      case "素材": return view.trim.source.assetId + "/" + view.trim.source.streamUid;
      case "轨道": return view.trackId;
      case "画面效果": return pixelEffectRanges(view).map(segment).join("、") || "无";
      case "音频": return view.audio.map(a => a.mute ? "静音" : Number(a.gainMilli) / 1000 + " dB").join("、") || "原音";
      case "转场": return view.transitions.map(t => t.kind + " " + displayTime(t.duration)).join("、") || "直切";
      case "字幕": {
        const other = view === before ? after : before;
        const changed = view.cues.filter(c => !same(c, other.cues.find(v => v.cueId === c.cueId)));
        return changed.slice(0, 3).map(c => "「" + c.text.slice(0, 36) + "」 " + segment(c.range)).join("、") || "无";
      }
      default: return "";
    }
  };
  return fields.map(field => {
    const left = display(before, field), right = display(after, field);
    return left !== right ? field + " " + left + " → " + right : field;
  }).join("；").slice(0, 2048);
}

function mediaChanges(before: EditingDocument, after: EditingDocument): Change[] {
  const oldClips = clipViews(before);
  const newClips = clipViews(after);
  const changes: Change[] = [];
  for (const clipId of new Set([...oldClips.keys(), ...newClips.keys()])) {
    const prev = oldClips.get(clipId), next = newClips.get(clipId);
    const view = next ?? prev!;
    const fields = prev && next ? Object.keys(view.fields).filter(key => !same(prev.fields[key], next.fields[key])) : ["镜头"];
    const moved = Boolean(prev && next && rationalCompare(prev.range.start, next.range.start) !== 0);
    if (moved) fields.push("节目位置");
    if (!fields.length) continue;
    const onlyCues = fields.length === 1 && fields[0] === "字幕";
    const onlyPixels = fields.length === 1 && fields[0] === "画面效果";
    const footprint = (clip?: ClipView, other?: ClipView) => {
      if (onlyPixels) return pixelEffectRanges(clip);
      if (onlyCues) return changedCueRanges(clip, other);
      return clip ? [clip.range, ...clip.cues.map(cue => cue.range)] : [];
    };
    const oldFootprint = footprint(prev, next), newFootprint = footprint(next, prev);
    changes.push({ difference: {
      clipId, trackId: view.trackId, range: newFootprint[0] ?? oldFootprint[0] ?? view.range, fields,
      manual: before.manualClipIds.includes(clipId), description: describeChange(fields, prev, next),
      kind: !prev ? "added" : !next ? "removed" : fields.length === 1 && moved ? "moved" : "changed",
    }, before: prev, after: next, oldFootprint, newFootprint });
  }
  const oldSettings = sequenceSettings(before.draft), newSettings = sequenceSettings(after.draft);
  const fields = Array.from(new Set([...Object.keys(oldSettings), ...Object.keys(newSettings)]))
    .filter(key => !same(Reflect.get(oldSettings, key), Reflect.get(newSettings, key)));
  if (fields.length) changes.push({ difference: { kind: "changed", fields, manual: before.manualClipIds.length > 0 }, oldFootprint: [], newFootprint: [] });
  return changes;
}

export function editingDiff(before: EditingDocument, after: EditingDocument): EditingDifference[] {
  const differences = mediaChanges(before, after).map(change => change.difference);
  for (const clipId of new Set([...before.protectedClips, ...after.protectedClips].map(p => p.clipId))) {
    if (before.protectedClips.find(p => p.clipId === clipId)?.mode !== after.protectedClips.find(p => p.clipId === clipId)?.mode) {
      differences.push({ kind: "changed", fields: ["片段保护"], clipId, manual: true });
    }
  }
  for (const trackId of new Set([...before.lockedTrackIds, ...after.lockedTrackIds])) {
    if (before.lockedTrackIds.includes(trackId) !== after.lockedTrackIds.includes(trackId)) {
      differences.push({ kind: "changed", fields: ["轨道锁定"], trackId, manual: true });
    }
  }
  return differences;
}

export function assertEditingScope(document: EditingDocument, scope: EditingScope): void {
  const ranges = editingProgramRanges(document);
  if (scope.clipIds.some(id => !ranges.has(id))) editorFailure("INVALID_ARGUMENT", "选区包含基础版本中不存在的片段。");
  if (scope.range) {
    assertPositiveRange(scope.range, "INVALID_ARGUMENT");
    const last = document.draft.trimOperations.filter(op => op.trackId === "v1").at(-1)!;
    if (rationalCompare(end(scope.range), end(ranges.get(last.clipId)!)) > 0) editorFailure("INVALID_ARGUMENT", "选区超出节目时长。");
  }
}

/** A linked cue can extend past its declared owner. Resolve the authorized union on the frozen clock. */
function withinSelectedRanges(range: TimeRange, selected: TimeRange[]): boolean {
  let cursor = range.start;
  for (const segment of selected) {
    if (rationalCompare(segment.start, cursor) > 0) break;
    const stop = end(segment);
    if (rationalCompare(stop, cursor) > 0) cursor = stop;
    if (rationalCompare(cursor, end(range)) >= 0) return true;
  }
  return false;
}

export function assertEditingCandidate(before: EditingDocument, after: EditingDocument, scope: EditingScope): EditingDifference[] {
  assertEditingScope(before, scope);
  const changes = mediaChanges(before, after);
  const allowed = new Set(scope.clipIds), locked = new Set(before.lockedTrackIds);
  const protectedClips = new Map(before.protectedClips.map(p => [p.clipId, p.mode]));
  const oldRanges = editingProgramRanges(before), newRanges = editingProgramRanges(after);
  const selectedTracks = new Set(before.draft.trimOperations.filter(clip=>allowed.has(clip.clipId)).map(clip=>clip.trackId));
  const protectedPictures = new Set([...protectedClips.keys(), ...before.draft.trimOperations.filter(clip=>locked.has(clip.trackId)).map(clip=>clip.clipId)]);
  const selection = [...allowed].map(id => oldRanges.get(id)!).sort((a, b) => rationalCompare(a.start, b.start));
  if (before.sequenceId !== after.sequenceId || before.draft.projectId !== after.draft.projectId ||
      !same(before.lockedTrackIds, after.lockedTrackIds) || !same(before.protectedClips, after.protectedClips)) {
    editorFailure("PLAN_SEMANTIC_INVALID", "候选不能移除保护、改变项目或更换序列。");
  }
  for (const { difference: d, before: prev, after: next, oldFootprint, newFootprint } of changes) {
    if (!d.clipId) {
      if (allowed.size || scope.range || locked.size || protectedClips.size) {
        editorFailure("PLAN_SEMANTIC_INVALID", "整片设置影响受保护内容或本次选区以外的内容：" + d.fields.join("、"));
      }
      continue;
    }
    const protection = protectedClips.get(d.clipId);
    if (protection && (protection === "position" || d.kind !== "moved")) {
      editorFailure("PLAN_SEMANTIC_INVALID", "候选改变了受保护片段 " + d.clipId + " 的" + d.fields.join("、"));
    }
    const tracks = new Set<string>();
    for (const view of [prev, next]) {
      if (!view) continue;
      tracks.add(view.trackId);
      const affected = d.kind === "added" || d.kind === "removed" || d.fields.includes("节目位置") || d.fields.includes("轨道")
        ? Object.values(view.effectTracks).flat() : d.fields.flatMap(field => view.effectTracks[field] ?? []);
      for (const track of affected) tracks.add(track);
    }
    if ([...tracks].some(track => locked.has(track))) {
      editorFailure("PLAN_SEMANTIC_INVALID", "候选影响了已锁轨道上的片段 " + d.clipId);
    }
    // A split or replacement may create new clip identities, but only on a selected track and inside its frozen footprint.
    const selectedObject = allowed.has(d.clipId) || (d.kind === "added" && selectedTracks.has(next!.trackId));
    if ((allowed.size && (!selectedObject || [...oldFootprint, ...newFootprint].some(range => !withinSelectedRanges(range, selection)))) ||
        (scope.range && [...oldFootprint, ...newFootprint].some(range => !contains(scope.range!, range)))) {
      editorFailure("PLAN_SEMANTIC_INVALID", "候选影响本次选区外的片段或节目位置：" + d.clipId);
    }
    // Cues and overlays can target a protected picture even when the model assigns a different clipId.
    for (const id of protectedPictures) {
      if (id === d.clipId) continue;
      for (const [view, ranges, footprint] of [[prev, oldRanges, oldFootprint], [next, newRanges, newFootprint]] as const) {
        const protectedRange = ranges.get(id);
        if (!protectedRange || !view) continue;
        const external = view.trackId === "v2" || d.fields.includes("字幕") || d.fields.includes("画面效果") || d.kind === "added" || d.kind === "removed" || d.kind === "moved"
          ? footprint : [view.range];
        if (external.some(r => intersects(r, protectedRange))) {
          editorFailure("PLAN_SEMANTIC_INVALID", "候选改变了受保护片段 " + id + " 内的画面、字幕或声音。");
        }
      }
    }
  }
  return changes.map(change => change.difference);
}
