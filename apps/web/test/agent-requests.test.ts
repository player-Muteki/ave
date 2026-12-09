import { describe, expect, it } from "vitest";
import type {
  CapabilitySet,
  PlanningRunSummary,
  ProjectSnapshot,
} from "@ave/contracts";
import {
  conversationReply,
  canOfferPersonAsset,
  requestOutcome,
  requestWork,
  visualCapabilityAdvice,
} from "../src/agent-requests.js";

const run: PlanningRunSummary = {
  runId: "new",
  projectId: "p",
  kind: "planning",
  state: "settled",
  createdAt: "2026-12-01T00:00:00Z",
};

describe("per-request results", () => {
  it("never attaches an old export through an equal hash or revision", () => {
    const snapshot = {
      plans: [
        { planId: "old-plan", runId: "old", planHash: "same" },
        { planId: "new-plan", runId: "new", planHash: "same" },
      ],
      approvals: [
        {
          approvalId: "old-approval",
          subjectType: "edit_plan",
          subjectId: "old-plan",
          planHash: "same",
        },
        {
          approvalId: "new-approval",
          subjectType: "edit_plan",
          subjectId: "new-plan",
          planHash: "same",
        },
        {
          approvalId: "review",
          subjectType: "candidate_revision",
          subjectId: "new-preview",
          planHash: "same",
        },
      ],
      jobs: [
        {
          jobId: "old-export",
          kind: "export",
          approvalId: "old-approval",
          planHash: "same",
          state: "completed",
        },
        {
          jobId: "new-preview",
          kind: "preview",
          approvalId: "new-approval",
          planHash: "same",
        },
        {
          jobId: "new-final",
          kind: "final",
          approvalId: "review",
          planHash: "same",
        },
      ],
    } as ProjectSnapshot;
    const work = requestWork(snapshot, "new");
    expect(work.plans.map((p) => p.planId)).toEqual(["new-plan"]);
    expect(work.jobs.map((j) => j.jobId)).toEqual(["new-preview", "new-final"]);
    expect(work.approvals.map((a) => a.approvalId)).toEqual([
      "new-approval",
      "review",
    ]);
    expect(requestWork(snapshot, "unrelated").jobs).toEqual([]);
  });

  it("recognises an explicitly shared job without inferring ownership", () => {
    const snapshot = {
      plans: [],
      approvals: [],
      jobs: [{ jobId: "shared", runId: "old", requestRunIds: ["old", "new"] }],
    } as unknown as ProjectSnapshot;
    expect(requestWork(snapshot, "new").jobs).toHaveLength(1);
    expect(requestWork(snapshot, "other").jobs).toEqual([]);
  });

  it("keeps a real text answer and distinguishes a no-result terminal state", () => {
    expect(
      requestOutcome(
        { ...run, detail: "目前无法确认添加人物，请提供参考素材。" },
        false,
      ).text,
    ).toContain("提供参考素材");
    expect(requestOutcome(run, false).text).toContain("尚未收到可确认的结果");
    expect(
      requestOutcome(
        { ...run, detail: "Planning completed without plan submission" },
        false,
      ).label,
    ).toBe("尚无可确认的结果");
    expect(requestOutcome(run, true).label).toBe("方案已提交");
  });

  it("does not colour stopped, failed or awaiting-input runs as successful", () => {
    expect(requestOutcome({ ...run, state: "failed" }, false).tone).toBe(
      "danger",
    );
    expect(requestOutcome({ ...run, state: "interrupted" }, false).label).toBe(
      "规划已停止",
    );
    expect(
      requestOutcome({ ...run, state: "awaiting_input" }, false).label,
    ).toBe("需要补充信息");
    expect(requestOutcome({ ...run, state: "running" }, false).label).toBe("正在规划");
  });

  it("localizes a legacy generic failure and preserves specific failure details", () => {
    const error = { code: "INTERNAL" as const, sanitizedDetail: "The video service could not complete the request", retryable: false };
    expect(requestOutcome({ ...run, state: "failed", error }, false).text).toContain("未提交剪辑方案");
    expect(requestOutcome({ ...run, state: "failed", error }, true).text).toContain("已提交");
    expect(requestOutcome({ ...run, state: "failed", error: { ...error, sanitizedDetail: "模型服务暂时无法连接" } }, false).text)
      .toBe("模型服务暂时无法连接");
  });

  it("offers the user a person asset after an unsubmitted insertion request", () => {
    const prompt = "你在前面的躺椅上接一个作者的老人，最好分辨率要和视频匹配";
    expect(canOfferPersonAsset({ ...run, prompt, state: "failed" }, false)).toBe(true);
    expect(canOfferPersonAsset({ ...run, prompt: "请加一位坐着的老人" }, false)).toBe(true);
    expect(canOfferPersonAsset({ ...run, prompt: "把一个坐着的老人放到前排椅子上" }, false)).toBe(true);
    expect(canOfferPersonAsset({ ...run, prompt }, true)).toBe(false);
    expect(canOfferPersonAsset({ ...run, prompt, state: "running" }, false)).toBe(false);
    expect(canOfferPersonAsset({ ...run, prompt, state: "awaiting_input" }, false)).toBe(false);
    for (const negative of ["把老人移除", "不要加人", "不要把人放到椅子上", "添加字幕给老人", "增加人物的亮度", "片中有几个人？"]) {
      expect(canOfferPersonAsset({ ...run, prompt: negative }, false)).toBe(false);
    }
  });

  it("keeps automatic video work in progress until the daemon confirms its saved export", () => {
    const snapshot = { workspace: { automaticExecution: true }, revision: "1", objectEdits: [], approvals: [],
      jobs: [], plans: [{ planId: "plan", runId: run.runId, revision: "1" }] } as unknown as ProjectSnapshot;
    expect(conversationReply(snapshot, run).phase).toBe("commentary");
    const exportJob = { jobId: "export", runId: run.runId, kind: "export", state: "completed" } as const;
    expect(conversationReply({ ...snapshot, jobs: [exportJob] } as ProjectSnapshot, run).phase).toBe("commentary");
    const saved = { ...exportJob, savedFile: { relativePath: "剪辑.mp4" } };
    expect(conversationReply({ ...snapshot, jobs: [saved] } as ProjectSnapshot, run)).toMatchObject({
      phase: "final_answer", outputs: [saved],
    });
    expect(conversationReply({ ...snapshot, plans: [] }, { ...run, detail: "素材有两段。" })).toMatchObject({
      phase: "final_answer", answer: "素材有两段。",
    });
  });

  it("never promotes a model registration or configuration to verified inference", () => {
    expect(
      visualCapabilityAdvice(
        { workerProfiles: [{ engine: "vace" }] } as CapabilitySet,
        "加一个人",
      ).state,
    ).toBe("unknown");
    const caps = {
      visualEditing: {
        generation: "configured",
        maskTracking: "configured",
        maxFrames: "9",
        maxTargets: "1",
        inferenceVerified: false,
      },
    } as CapabilitySet;
    const advice = visualCapabilityAdvice(caps, "在视频里 P 一个人");
    expect(advice.text).toContain("透明人物图片");
    expect(advice.limits).toBe("");
    const removal = visualCapabilityAdvice(caps, "移除躺椅旁的人");
    expect(removal.text).toContain("尚未验证实际推理");
    expect(removal.limits).toContain("9 帧");
    expect(
      visualCapabilityAdvice(
        {
          ...caps,
          visualEditing: { ...caps.visualEditing!, generation: "unavailable" },
        },
        "去人",
      ).text,
    ).toContain("未配置");
  });
});
