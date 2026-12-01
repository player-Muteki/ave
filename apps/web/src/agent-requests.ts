import type {
  CapabilitySet,
  PlanningRunSummary,
  ProjectSnapshot,
} from "@ave/contracts";

export function requestWork(snapshot: ProjectSnapshot, runId: string) {
  const workflowId = snapshot.planningRuns?.find(
    (run) => run.runId === runId,
  )?.objectWorkflowId;
  const plans = snapshot.plans.filter(
    (plan) =>
      plan.runId === runId ||
      (workflowId &&
        plan.generationRequests.some((g) => g.objectWorkflowId === workflowId)),
  );
  const planIds = new Set(plans.map((plan) => plan.planId));
  const approvals = new Set(
    snapshot.approvals
      .filter((a) => a.subjectType === "edit_plan" && planIds.has(a.subjectId))
      .map((a) => a.approvalId),
  );
  const jobs = new Set(
    snapshot.jobs
      .filter(
        (job) =>
          job.runId === runId ||
          job.requestRunIds?.includes(runId) ||
          (workflowId && job.objectTask?.workflowId === workflowId),
      )
      .map((job) => job.jobId),
  );
  // Recover legacy links through exact approval subjects, never equal hashes or revisions.
  let changed = true;
  while (changed) {
    changed = false;
    for (const job of snapshot.jobs) {
      if (
        job.approvalId &&
        approvals.has(job.approvalId) &&
        !jobs.has(job.jobId)
      ) {
        jobs.add(job.jobId);
        changed = true;
      }
    }
    for (const approval of snapshot.approvals) {
      if (jobs.has(approval.subjectId) && !approvals.has(approval.approvalId)) {
        approvals.add(approval.approvalId);
        changed = true;
      }
    }
  }
  return {
    plans,
    jobs: snapshot.jobs.filter((job) => jobs.has(job.jobId)),
    approvals: snapshot.approvals.filter((a) => approvals.has(a.approvalId)),
  };
}

export function requestOutcome(run: PlanningRunSummary, hasPlan: boolean) {
  if (run.state === "failed")
    return {
      label: "规划失败",
      tone: "danger",
      text:
        run.error?.sanitizedDetail ??
        run.detail ??
        "规划未能完成，请查看详情或重新提出请求。",
    };
  if (run.state === "interrupted")
    return {
      label: "规划已停止",
      tone: "",
      text: "本次规划已停止。已提交的方案和媒体任务仍以各自状态为准。",
    };
  if (run.state === "awaiting_input")
    return {
      label: "需要补充信息",
      tone: "warn",
      text: run.detail ?? "请回答本轮提问后继续。",
    };
  if (run.state === "running")
    return {
      label: "正在规划",
      tone: "accent",
      text: "AI 正在检查项目并组织答复，尚未代表剪辑完成。",
    };
  if (hasPlan)
    return {
      label: "方案已提交",
      tone: "warn",
      text: "请检查本轮修改与审批状态；规划结束不代表已执行。",
    };
  if (run.objectWorkflowId)
    return {
      label: "等待对象处理",
      tone: "warn",
      text: run.detail ?? "已打开对象编辑，请在对象面板检查分析结果。",
    };
  if (
    run.detail?.trim() &&
    run.detail !== "Planning completed without plan submission"
  )
    return { label: "AI 答复", tone: "", text: run.detail };
  return {
    label: "尚无可确认的结果",
    tone: "warn",
    text: "规划已结束，尚未收到可确认的结果。请重新同步或查看技术详情；目前不能确认已经完成修改。",
  };
}

export function visualCapabilityAdvice(
  capabilities: CapabilitySet | null | undefined,
  prompt = "",
) {
  const visual = capabilities?.visualEditing;
  const needsVisual =
    /人物|去人|移除.*人|删除.*人|添加.*人|加.*人|p.*人|掩码|换背景/i.test(
      prompt,
    );
  const addition = /添加.*人|加.*人|p.*人|放.*人/i.test(prompt);
  const state = !visual ? "unknown" : visual.generation;
  const text =
    state === "unavailable"
      ? "本机未配置视觉生成运行环境。ChatGPT 授权仅用于规划，不能代替生成权重和兼容硬件。"
      : state === "configured"
        ? "视觉生成环境已配置，尚未验证实际推理；执行仍需掩码、许可与审批。"
        : "视觉生成能力尚未检测，不能确认本机能够执行人物或背景生成。";
  return {
    needsVisual,
    state,
    text: `${text}${addition ? " 添加人物与去人是不同操作，当前对象流程面向去人与掩码编辑，不能据此承诺添加人物。" : ""}`,
    limits: `对象流程限单目标、连续 ${visual?.maxFrames ?? "9"} 帧；当前选区可能长于该范围。`,
  };
}
