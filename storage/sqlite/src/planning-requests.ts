import type { TransactionCoordinator } from "./coordinator.js";
import { editorFailure } from "@ave/contracts";
import {
  PlanningEditingContextSchema,
  PlanningRunSummarySchema,
  planningCommentary,
  type AcceptedEditPlan,
  type EditorEvent,
  type PlanningRunSummary,
} from "@ave/contracts";

/** Rebuild display history from durable events, without matching by hash or time. */
export function restorePlanningRequests(
  projectId: string,
  events: EditorEvent[],
  plans: AcceptedEditPlan[],
) {
  const runs = new Map<string, PlanningRunSummary>();
  const commentary = new Map<string, NonNullable<PlanningRunSummary["commentary"]>>();
  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | null;
    const runId = event.runId ?? payload?.runId;
    if (typeof runId !== "string" || !payload) continue;
    const previous = runs.get(runId);
    if (event.type === "agent.message") {
      const message = planningCommentary(event);
      if (message) {
        const messages = commentary.get(runId);
        if (messages) messages.push(message);
        else commentary.set(runId, [message]);
      }
      continue;
    }
    if (event.type === "workspace.execution.failed" && previous) {
      const detail = payload.error as { sanitizedDetail?: string } | undefined;
      runs.set(runId, { ...previous, executionError: detail?.sanitizedDetail ?? "视频未能执行。" });
      continue;
    }
    if (
      event.type === "run.instruction" &&
      previous &&
      typeof payload.text === "string" &&
      (payload.kind === "steer" || payload.kind === "follow_up")
    ) {
      const editing = PlanningEditingContextSchema.safeParse(payload.editing);
      runs.set(runId, {
        ...previous,
        ...(editing.success ? { editing: editing.data } : {}),
        instructions: [
          ...(previous.instructions ?? []),
          { kind: payload.kind, text: payload.text, seq: event.seq },
        ],
      });
      continue;
    }
    const state =
      event.type === "run.started" ? "running" : event.type.slice(4);
    if (event.type === "plan.proposed") {
      if (payload.renderOnly === true) continue;
      if (!previous) {
        const plan = plans.find(
          (plan) => plan.planId === payload.planId && plan.runId === runId,
        );
        const workflowId = plan?.generationRequests[0]?.objectWorkflowId;
        if (
          workflowId &&
          [...runs.values()].some((run) => run.objectWorkflowId === workflowId)
        )
          continue;
        if (plan)
          runs.set(runId, {
            runId,
            projectId,
            ...(typeof payload.conversationId === "string" ? { conversationId: payload.conversationId } : {}),
            kind: "manual",
            state: "settled",
            createdAt: event.occurredAt,
            prompt: plan.intent,
            detail: "方案已提交，请检查修改并批准。",
            ...(plan.trimOperations.length === 1
              ? {
                  scope: {
                    assetId: plan.trimOperations[0]!.source.assetId,
                    expectedRevision: plan.revision,
                    sourceRange: plan.trimOperations[0]!.sourceRange,
                  },
                }
              : {}),
          });
      }
      continue;
    }
    if (
      ![
        "running",
        "awaiting_input",
        "settled",
        "interrupted",
        "failed",
      ].includes(state)
    )
      continue;
    const result = PlanningRunSummarySchema.parse({
      ...previous,
      runId,
      projectId,
      kind: payload.kind ?? previous?.kind ?? "planning",
      state,
      createdAt: previous?.createdAt ?? event.occurredAt,
      ...(typeof payload.conversationId === "string" ? { conversationId: payload.conversationId } : {}),
      ...(typeof payload.requestId === "string"
        ? { requestId: payload.requestId }
        : {}),
      ...(typeof payload.prompt === "string" ? { prompt: payload.prompt } : {}),
      ...(payload.scope ? { scope: payload.scope } : {}),
      ...(payload.editing ? { editing: payload.editing } : {}),
      ...(payload.model ? { model: payload.model } : {}),
      ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
      ...(payload.error ? { error: payload.error } : {}),
      ...(typeof payload.objectWorkflowId === "string"
        ? { objectWorkflowId: payload.objectWorkflowId }
        : {}),
    });
    runs.set(runId, result);
  }
  // Legacy histories may contain a public message before the first preserved lifecycle event.
  for (const [runId, messages] of commentary) {
    const run = runs.get(runId);
    if (run) run.commentary = messages;
  }
  return [...runs.values()];
}


/** The plan event binds new proposals to a chat. Older receipts can identify a chat only when the run is unambiguous. */
export function planConversation(tx: TransactionCoordinator, projectId: string, planId: string, runId: string): string | undefined {
  const exact = tx.rows(`SELECT json_extract(document,'$.payload.conversationId') FROM events WHERE project_id=?
    AND json_extract(document,'$.type')='plan.proposed' AND json_extract(document,'$.payload.planId')=?
    AND json_extract(document,'$.payload.conversationId') IS NOT NULL LIMIT 1`,projectId,planId)[0];
  if (exact) return exact;
  const legacy = tx.rows(`SELECT DISTINCT json_extract(document,'$.payload.conversationId') FROM events WHERE project_id=?
    AND json_extract(document,'$.runId')=? AND json_extract(document,'$.type') IN ('run.started','run.settled')
    AND json_extract(document,'$.payload.conversationId') IS NOT NULL LIMIT 2`,projectId,runId);
  if (legacy.length > 1) editorFailure("NEEDS_RECONCILIATION", "历史方案的请求涉及多个聊天，无法确认方案来源");
  return legacy[0];
}
