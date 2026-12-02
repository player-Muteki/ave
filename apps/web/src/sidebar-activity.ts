import type {
  ApprovalRequest,
  JobSnapshot,
  JobState,
  ProjectSnapshot,
} from "@ave/contracts";
import { jobAwaitsUser } from "./review-model.js";
import {
  deriveProjectHealth,
  type ProjectHealthBucket,
} from "./workbench-state.js";

export const CHAT_ACTIVITY = {
  running: "正在处理",
  review: "待确认",
  input: "待补充",
};
type Activity = keyof typeof CHAT_ACTIVITY;
const priority = { running: 1, review: 2, input: 3 };
const jobActivity: Partial<Record<JobState, Activity>> = {
  analyzing: "running",
  rendering_preview: "running",
  rendering_final: "running",
  validating: "running",
  pausing: "running",
  cancel_requested: "running",
  awaiting_inputs: "input",
  awaiting_plan_approval: "review",
  awaiting_delivery_approval: "review",
  awaiting_review: "review",
};

export function summarizeSidebarActivity(snapshot: ProjectSnapshot) {
  const byChat = new Map<string, Activity>();
  const chatForRun = new Map<string, string>();
  const editingRuns = new Set<string>();
  const mark = (chat: string | undefined, state: Activity) => {
    if (!chat) return;
    const prior = byChat.get(chat);
    if (!prior || priority[state] > priority[prior]) byChat.set(chat, state);
  };
  for (const run of snapshot.planningRuns ?? []) {
    if (run.kind === "manual" && !run.conversationId) continue;
    const chat = run.conversationId ?? "legacy";
    chatForRun.set(run.runId, chat);
    if(run.editing) editingRuns.add(run.runId);
    if (run.state === "awaiting_input") mark(chat, "input");
    if (run.state === "running") mark(chat, "running");
  }
  const planRuns = new Map(
    snapshot.plans.map((plan) => [plan.planId, plan.runId]),
  );
  const approvalRuns = new Map<string, string>();
  const approvalsBySubject = new Map<string, ApprovalRequest[]>();
  for (const approval of snapshot.approvals) {
    const prior = approvalsBySubject.get(approval.subjectId);
    if (prior) prior.push(approval);
    else approvalsBySubject.set(approval.subjectId, [approval]);

    if (approval.subjectType !== "edit_plan") continue;
    const run = planRuns.get(approval.subjectId);
    if (!run) continue;
    approvalRuns.set(approval.approvalId, run);
    if (approval.status === "pending") mark(chatForRun.get(run), "review");
  }
  const relevantJobs: JobSnapshot[] = [];
  for (const job of snapshot.jobs) {
    // A version-bound preview is complete at review. Only an explicit export starts its own delivery chain.
    const runId = job.planId && planRuns.get(job.planId);
    if (job.kind === "preview" && job.state === "awaiting_review" && runId && editingRuns.has(runId)) continue;
    // Preview/final jobs retain their review state after the next stage is approved.
    if (
      (job.state === "awaiting_review" ||
        job.state === "awaiting_delivery_approval") &&
      !jobAwaitsUser(job, approvalsBySubject.get(job.jobId) ?? [])
    )
      continue;
    relevantJobs.push(job);
    const state = jobActivity[job.state];
    if (!state) continue;
    const planRun = job.planId ? planRuns.get(job.planId) : undefined;
    const approvalRun = job.approvalId
      ? approvalRuns.get(job.approvalId)
      : undefined;
    for (const runId of [
      job.runId,
      planRun,
      approvalRun,
      ...(job.requestRunIds ?? []),
    ]) {
      if (runId) mark(chatForRun.get(runId), state);
    }
  }
  const states = new Set(byChat.values());
  let health: ProjectHealthBucket = deriveProjectHealth({
    ...snapshot,
    jobs: relevantJobs,
  });
  if (states.has("input") || states.has("review")) health = "needs_input";
  else if (health !== "needs_input" && states.has("running"))
    health = "running";
  return { byChat, health };
}
