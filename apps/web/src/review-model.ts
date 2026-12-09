import type {
  AcceptedEditPlan,
  ApprovalRequest,
  JobSnapshot,
  SourceAsset,
} from "@ave/contracts";
import {
  describeAssetMeta,
  formatTimecode,
  rationalToSeconds,
} from "./workbench-state.js";

export function describeEditPlan(
  plan: AcceptedEditPlan,
  assets: readonly SourceAsset[],
) {
  const rows: Array<{ label: string; detail: string }> = [];
  for (const op of plan.trimOperations) {
    const asset = assets.find((item) => item.assetId === op.source.assetId);
    const start = rationalToSeconds(op.sourceRange.start);
    const fps = asset ? describeAssetMeta(asset).fps : 25;
    const end = start + rationalToSeconds(op.sourceRange.duration);
    rows.push({
      label: "裁剪视频",
      detail: `${asset?.displayName ?? "源素材"} · ${formatTimecode(start, fps)} — ${formatTimecode(end, fps)}`,
    });
    if (op.pixelProgram) {
      const range = op.pixelProgram.activeRange ?? op.recordRange;
      const from = Math.max(rationalToSeconds(range.start), rationalToSeconds(op.recordRange.start));
      const until = Math.min(rationalToSeconds(range.start) + rationalToSeconds(range.duration),
        rationalToSeconds(op.recordRange.start) + rationalToSeconds(op.recordRange.duration));
      if (until > from) rows.push({
        label: "画面效果",
        detail: `${asset?.displayName ?? op.clipId} · ${op.trackId} 轨 ${formatTimecode(from, fps)} — ${formatTimecode(until, fps)}`,
      });
    }
  }
  for (const op of plan.audioOperations)
    rows.push({
      label: "声音处理",
      detail: op.mute
        ? "关闭所选片段声音"
        : `音量 ${Number(op.gainMilli) / 1000} dB${op.fadeIn ? " · 淡入" : ""}${op.fadeOut ? " · 淡出" : ""}`,
    });
  for (const op of plan.transformOperations)
    rows.push({
      label: "画面调整",
      detail: `裁切 / 缩放${op.rotationDegrees !== "0" ? ` · 旋转 ${op.rotationDegrees}°` : ""}`,
    });
  for (const op of plan.transitionOperations)
    rows.push({
      label: "转场",
      detail: `${op.kind === "crossfade" ? "交叉溶解" : "淡入淡出"} · ${rationalToSeconds(op.duration).toFixed(2)} 秒`,
    });
  for (const op of plan.subtitleOperations)
    rows.push({ label: "字幕", detail: op.text });
  for (const op of plan.generationRequests)
    rows.push({
      label: "局部生成",
      detail: `${op.frameCount} 帧 · ${op.modelId} · 需要已批准的掩码与可用运行环境`,
    });
  return rows;
}

export const APPROVAL_LABELS: Record<string, string> = {
  pending: "待确认",
  approved: "已批准",
  rejected: "已拒绝",
  superseded: "已被新方案替代",
  expired: "已过期",
  revoked: "已撤销",
};
export const PURPOSE_LABELS: Record<string, string> = {
  input: "素材与选区",
  preview: "预览方案",
  final: "成片渲染",
  export: "导出交付",
};
export const JOB_LABELS: Record<string, string> = {
  analyzing: "分析中",
  rendering_preview: "生成预览",
  awaiting_review: "等待审片",
  rendering_final: "生成成片",
  awaiting_delivery_approval: "等待交付确认",
  completed: "已完成",
  failed: "处理失败",
  cancelled: "已取消",
  cancel_requested: "正在取消",
  validating: "校验中",
  paused: "已暂停",
  pausing: "正在暂停",
};

export function jobReviewDecision(
  job: JobSnapshot,
  approvals: readonly ApprovalRequest[],
) {
  if (!["awaiting_review", "awaiting_delivery_approval"].includes(job.state))
    return undefined;
  return [...approvals]
    .reverse()
    .find(
      (a) =>
        a.subjectId === job.jobId &&
        a.purpose === (job.kind === "preview" ? "final" : "export"),
    )?.status;
}

export function jobAwaitsUser(
  job: JobSnapshot,
  approvals: readonly ApprovalRequest[],
) {
  if (!["awaiting_review", "awaiting_delivery_approval"].includes(job.state))
    return false;
  const decision = jobReviewDecision(job, approvals);
  return decision === undefined || decision === "pending";
}

export function jobProgress(job: JobSnapshot): number | null {
  const done = Number(job.progress?.completedUnits);
  const total = Number(job.progress?.totalUnits);
  return Number.isFinite(done) && Number.isFinite(total) && total > 0
    ? Math.max(0, Math.min(100, Math.round((done / total) * 100)))
    : null;
}

/** Mirrors readable media stages; daemon remains the authorization authority. */
export function canPreviewJob(job: JobSnapshot): boolean {
  return (
    (job.kind === "preview" &&
      job.state === "awaiting_review" &&
      job.artifacts.some((a) => a.kind === "candidate")) ||
    (job.kind === "export" &&
      job.state === "completed" &&
      job.artifacts.some((a) => a.kind === "export"))
  );
}
