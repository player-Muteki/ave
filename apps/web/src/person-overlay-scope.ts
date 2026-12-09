import { addEditingTime, editingProgramRanges, type EditingScope, type EditingState, type PlanningRunSummary, type TimeRange } from "@ave/contracts";
import { compareRationally as compare, rationalToSeconds, secondsToCleanString } from "./workbench-state.js";

type Continuation = { scope?: EditingScope; notice?: string; label?: string; blocked?: boolean };
const end = (r: TimeRange) => addEditingTime(r.start, r.duration);

/** A V1-only selection cannot add a V2 clip. Offer the exact same programme interval
 * with an explicit track-scope change, only on the original version. */
export function personOverlayContinuation(run: PlanningRunSummary | undefined, current: EditingState["current"]): Continuation {
  if (!run) return {};
  if ((run.editing?.baseVersion ?? 0) !== (current?.version ?? 0))
    return { blocked: true, notice: "时间线版本已变化。人物图片可以单独加入素材库，请在当前时间线上重新选择要叠加的时段并发起编辑。" };
  const scope = run.editing?.scope;
  if (!scope?.clipIds.length || !current) return { scope };
  const doc = current.document;
  const clips = doc.draft.trimOperations.filter(c => scope.clipIds.includes(c.clipId));
  if (clips.some(c => c.trackId === "v2")) return { scope };
  const manual = { blocked: true, notice: "原片段选区无法新增人物叠加轨。可以先导入图片，再在时间线上选择一个可编辑的连续时段发起叠加请求。" };
  if (clips.length !== scope.clipIds.length || doc.lockedTrackIds.includes("v2")) return manual;
  const clock = editingProgramRanges(doc);
  const spans = clips.map(c => clock.get(c.clipId)!).sort((a, b) => compare(a.start, b.start));
  const limit = scope.range && end(scope.range);
  let span: TimeRange | undefined;
  for (const part of spans) {
    const start = scope.range && compare(scope.range.start, part.start) > 0 ? scope.range.start : part.start;
    const stop = limit && compare(limit, end(part)) < 0 ? limit : end(part);
    if (compare(start, stop) >= 0) continue;
    if (span && compare(start, end(span)) > 0) return manual;
    if (!span) span = { start, duration: addEditingTime(stop, start, -1) };
    else if (compare(stop, end(span)) > 0) span.duration = addEditingTime(stop, span.start, -1);
  }
  if (!span) return manual;
  const range = span;
  const protectedClips = new Set(doc.protectedClips.map(c => c.clipId));
  if (doc.draft.trimOperations.some(c => {
    if (!protectedClips.has(c.clipId) && !doc.lockedTrackIds.includes(c.trackId)) return false;
    const part = clock.get(c.clipId)!;
    return compare(range.start, end(part)) < 0 && compare(part.start, end(range)) < 0;
  })) return manual;
  const seconds = (t: typeof range.start) => secondsToCleanString(rationalToSeconds(t));
  return { scope: { clipIds: [], range }, label: "允许在原时段添加叠加轨并继续",
    notice: `原请求只选中了现有片段。导入后，你可以允许 Agent 在节目 ${seconds(range.start)}–${seconds(end(range))} 秒内规划人物叠加。` };
}
