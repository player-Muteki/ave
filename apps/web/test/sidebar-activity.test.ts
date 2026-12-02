import { expect, it } from "vitest";
import type { ProjectSnapshot } from "@ave/contracts";
import { summarizeSidebarActivity } from "../src/sidebar-activity.js";

it("attributes active media jobs to their chat, including manual trim, while prioritizing real prompts for input", () => {
  const snapshot = {
    planningRuns: [
      {
        runId: "trim",
        conversationId: "first",
        kind: "manual",
        state: "settled",
      },
      {
        runId: "reuse",
        conversationId: "second",
        kind: "planning",
        state: "settled",
      },
      {
        runId: "ask",
        conversationId: "second",
        kind: "planning",
        state: "awaiting_input",
      },
      { runId: "manual-without-chat", kind: "manual", state: "settled" },
    ],
    plans: [{ planId: "cut", runId: "trim" }],
    approvals: [
      {
        subjectType: "edit_plan",
        subjectId: "cut",
        approvalId: "approved",
        status: "approved",
      },
    ],
    jobs: [
      {
        state: "rendering_final",
        approvalId: "approved",
        requestRunIds: ["reuse"],
      },
      { state: "analyzing", runId: "manual-without-chat" },
    ],
  } as unknown as ProjectSnapshot;
  const summary = summarizeSidebarActivity(snapshot);
  expect([...summary.byChat]).toEqual([
    ["second", "input"],
    ["first", "running"],
  ]);
  expect(summary.health).toBe("needs_input");
  expect(
    summarizeSidebarActivity({ ...snapshot, jobs: [] }).byChat.has("first"),
  ).toBe(false);
});

it("clears chat and project attention when an approved preview and final have produced a completed export", () => {
  const snapshot = {
    planningRuns: [
      {
        runId: "trim",
        conversationId: "chat",
        kind: "manual",
        state: "settled",
      },
    ],
    plans: [],
    jobs: [
      {
        jobId: "preview",
        kind: "preview",
        state: "awaiting_review",
        runId: "trim",
      },
      {
        jobId: "final",
        kind: "final",
        state: "awaiting_delivery_approval",
        runId: "trim",
      },
      { jobId: "export", kind: "export", state: "completed", runId: "trim" },
    ],
    approvals: [
      { subjectId: "preview", purpose: "final", status: "approved" },
      { subjectId: "final", purpose: "export", status: "approved" },
    ],
  } as unknown as ProjectSnapshot;
  expect(summarizeSidebarActivity(snapshot)).toEqual({
    health: "done",
    byChat: new Map(),
  });
  const awaiting = { ...snapshot, approvals: snapshot.approvals.slice(0, 1) };
  expect(summarizeSidebarActivity(awaiting).byChat.get("chat")).toBe("review");
});
