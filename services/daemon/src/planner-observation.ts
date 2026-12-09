import {
  editingProgramRanges, editorFailure, VIDEO_OBSERVATION_MAX_FRAMES,
  type EditorPrincipal, type Rational, type SourceAsset, type StartPlanningRunInput,
  type TimeRange, type VideoObservationRequest,
} from "@ave/contracts";
import { rationalAdd, rationalCompare, rationalSub, reduceRational } from "@ave/domain";
import type { AveStore } from "@ave/sqlite";
import type { FrozenEditingContext } from "./editing-planning.js";

const endOf = (range: TimeRange) => rationalAdd(range.start, range.duration);
const minTime = (a: Rational, b: Rational) => rationalCompare(a, b) <= 0 ? a : b;
const maxTime = (a: Rational, b: Rational) => rationalCompare(a, b) >= 0 ? a : b;
const multiply = (a: Rational, b: Rational) =>
  reduceRational(BigInt(a.num) * BigInt(b.num), BigInt(a.den) * BigInt(b.den));

function intersection(a: TimeRange, b: TimeRange): TimeRange | undefined {
  const start = maxTime(a.start, b.start);
  const end = minTime(endOf(a), endOf(b));
  if (rationalCompare(start, end) < 0) return { start, duration: rationalSub(end, start) };
}

/** Map the frozen program selection back to authorized source intervals before decoding. */
export function observationScope(
  asset: SourceAsset,
  observation: VideoObservationRequest,
  selected: StartPlanningRunInput["objectEditScope"],
  editing?: FrozenEditingContext,
): TimeRange | undefined {
  if (selected && selected.assetId !== asset.assetId)
    editorFailure("PERMISSION_DENIED", "只能查看本轮选中的素材");
  let ranges: TimeRange[] = [];
  if (editing && (editing.scope.range || editing.scope.clipIds.length)) {
    const { document, scope } = editing;
    if (!document) editorFailure("PERMISSION_DENIED", "本轮没有可查看的节目选区");
    const program = editingProgramRanges(document);
    for (const clip of document.draft.trimOperations) {
      if (clip.source.assetId !== asset.assetId || clip.source.assetContentHash !== asset.original.sha256 ||
          clip.source.streamUid !== observation.streamUid ||
          (scope.clipIds.length && !scope.clipIds.includes(clip.clipId))) continue;
      const slot = program.get(clip.clipId)!;
      const part = scope.range ? intersection(slot, scope.range) : slot;
      if (!part) continue;
      if (clip.frameHold) {
        const stream = asset.streams.find(s => s.streamUid === observation.streamUid);
        if (stream) ranges.push({ start: clip.frameHold, duration: stream.timeBase });
      } else {
        const offset = clip.reverse ? rationalSub(endOf(slot), endOf(part)) : rationalSub(part.start, slot.start);
        const speed = clip.speed ?? { num: "1", den: "1" };
        const permitted = intersection(clip.sourceRange, {
          start: rationalAdd(clip.sourceRange.start, multiply(offset, speed)),
          duration: multiply(part.duration, speed),
        });
        if (permitted) ranges.push(permitted);
      }
    }
    if (selected) ranges = ranges.flatMap(r => intersection(r, selected.sourceRange) ?? []);
  } else if (selected) {
    ranges.push(selected.sourceRange);
  } else {
    return undefined;
  }
  const merged: TimeRange[] = [];
  for (const range of ranges.sort((a, b) => rationalCompare(a.start, b.start))) {
    const previous = merged.at(-1);
    if (previous && rationalCompare(range.start, endOf(previous)) <= 0) {
      previous.duration = rationalSub(maxTime(endOf(previous), endOf(range)), previous.start);
    } else {
      merged.push({ ...range });
    }
  }
  const requested = observation.sourceRange;
  if (!requested && merged.length === 1) return merged[0];
  if (!requested && merged.length > 1)
    editorFailure("INVALID_ARGUMENT", "选区对应多个不连续的原片区间，请指定其中一个 sourceRange");
  const allowed = requested && merged.find(r => rationalCompare(r.start, requested.start) <= 0 &&
    rationalCompare(endOf(requested), endOf(r)) <= 0);
  if (!allowed) editorFailure("PERMISSION_DENIED", "观察区间超出本轮授权选区");
  return allowed;
}

export function isLoopbackPlanner(url: URL): boolean {
  return ["http:", "https:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
}

/** Old cloud planning grants only cover text. Image grants pin the actual provider origin. */
export function observationFrameLimit(
  store: AveStore, projectId: string, principal: EditorPrincipal,
  model: StartPlanningRunInput["model"], endpoint: string,
): number {
  store.devices.authorizeProject(projectId, principal, "operator");
  const url = new URL(endpoint);
  const policy = model && store.plans.listModelPolicies(projectId, principal)
    .find(p => p.provider === model.provider && p.modelId === model.id);
  if (model && (!policy || !store.plans.modelAllowed(projectId, "planning", model, principal)))
    editorFailure("PERMISSION_DENIED", "项目已撤销此规划模型的许可");
  if (!isLoopbackPlanner(url) || policy?.location === "cloud") {
    if (url.protocol !== "https:" || !store.projects.cloudModelsAllowed(projectId) ||
        policy?.location !== "cloud" || policy.framePreviewDestination !== url.origin)
      editorFailure("PERMISSION_DENIED", "本次没有发送画面。请打开「模型与授权」→「项目 AI 模型」，在当前云模型的「视频预览帧」下核对接收地址并点击「允许发送预览帧」，然后重新发送问题。");
  }
  const limit = policy?.maxFrames === undefined ? VIDEO_OBSERVATION_MAX_FRAMES :
    Math.min(Number(policy.maxFrames), VIDEO_OBSERVATION_MAX_FRAMES);
  if (limit < 1) editorFailure("PERMISSION_DENIED", "模型策略未允许发送任何帧");
  return limit;
}
