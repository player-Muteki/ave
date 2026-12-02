import type {
  CapabilitySet,
  PlanningRunSummary,
  ProjectSnapshot,
} from "@ave/contracts";

export function requestWork(
  snapshot: ProjectSnapshot,
  idOrRun: string | PlanningRunSummary,
) {
  const run =
    typeof idOrRun === "string"
      ? snapshot.planningRuns?.find((item) => item.runId === idOrRun)
      : idOrRun;
  const runId = typeof idOrRun === "string" ? idOrRun : idOrRun.runId;
  const workflowId = run?.objectWorkflowId;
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
      text: "正在处理你的请求…",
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

/** Displayed chat text and files have the same authoritative source in the transcript and search. */
export function conversationReply(
  snapshot: ProjectSnapshot,
  run: PlanningRunSummary,
  work = requestWork(snapshot, run),
) {
  const workflow = snapshot.objectEdits.find(
    (item) => item.workflowId === run.objectWorkflowId,
  );
  const outcome =
    workflow?.state === "failed"
      ? {
          label: "对象处理失败",
          tone: "danger",
          text: "对象处理未完成，请在对象编辑面板查看原因；已结束的规划不代表媒体处理成功。",
        }
      : requestOutcome(run, work.plans.length > 0);
  const automatic = snapshot.workspace?.automaticExecution;
  const outputs = work.jobs.filter(
    (job) =>
      job.kind === "export" && job.state === "completed" && job.savedFile,
  );
  const failed = work.jobs.findLast(
    (job) => job.state === "failed" || job.saveError,
  );
  const cancelled = work.jobs.findLast((job) => job.state === "cancelled");
  let answer = outcome.text;
  let phase: "commentary" | "final_answer" =
    run.state === "running" || run.state === "awaiting_input"
      ? "commentary"
      : "final_answer";
  if (workflow?.state === "analyzing") {
    phase = "commentary";
    answer = "正在分析画面中的人物。";
  }
  if (run.editing && work.plans.length && run.state !== "failed") {
    const label = run.editing.baseVersion === 0 ? "初稿" : "候选修改";
    const ready = work.jobs.some(job => job.kind === "preview" && job.state === "awaiting_review" &&
      job.artifacts.some(artifact => artifact.kind === "candidate"));
    if (run.executionError || failed || cancelled) {
      answer = run.executionError ?? failed?.error?.sanitizedDetail ?? (cancelled ? "本轮预览已取消。" : "预览生成失败。");
    } else if (ready) {
      answer = label + "的预览已生成，可在工程预览中查看。";
    } else {
      answer = "已保存" + label + "，正在准备预览。";
      phase = "commentary";
    }
  } else if (automatic && work.plans.length && run.state !== "failed") {
    if (snapshot.workspace?.error) answer = snapshot.workspace.error;
    else if (run.executionError) answer = run.executionError;
    else if (failed)
      answer =
        failed.saveError ??
        failed.error?.sanitizedDetail ??
        "视频处理失败，请调整要求后重试。";
    else if (outputs.length)
      answer = "视频已生成并保存到工作文件夹。点击下面的文件即可预览。";
    else if (cancelled) answer = "本轮视频处理已停止。";
    else if (work.plans.every((plan) => plan.revision !== snapshot.revision))
      answer = "项目已发生新的修改，本轮尚未执行的编辑已失效。";
    else {
      phase = "commentary";
      answer = work.jobs.some((job) => job.kind === "final")
        ? "正在生成视频，完成后会自动保存到工作文件夹。"
        : "正在准备并处理视频…";
    }
  }
  const isPlanningStatus = run.state === "running" && !work.plans.length && outcome.label === "正在规划" && answer === outcome.text;
  return { outcome, answer, outputs, automatic, phase, isPlanningStatus };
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
