import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AcceptedEditPlan,
  CapabilitySet,
  PlanningRunSummary,
  ApprovalRequest,
  EditorEvent,
  JobSnapshot,
  ModelPolicyListResultSchema,
  ProjectSnapshot,
  RunQuestion,
  SourceAsset,
  StartPlanningRunInput,
} from "@ave/contracts";
import type { z } from "zod";
import { ChatGptPanel, type ChatGptBridge } from "../ChatGptPanel.js";
import {
  describeEditPlan,
  APPROVAL_LABELS,
  PURPOSE_LABELS,
  JOB_LABELS,
  jobProgress,
  canPreviewJob,
  jobReviewDecision,
  jobAwaitsUser,
} from "../review-model.js";
import { Icon } from "./Icon.js";
import {
  chronologicalConversation,
  confirmedSubmission,
  conversationTranscript,
  mergeRunEvents,
  PlanningSubmissionError,
  type LocalAgentMessage,
} from "../conversation-feed.js";
import { ChatMarkdown } from "./ChatMarkdown.js";
import { RunActivity } from "./RunActivity.js";
import { ConversationDisclosureProvider, ConversationFinder, useConversationReader } from "./ConversationReading.js";
import { ModelPicker } from "./ModelPicker.js";
import { Modal } from "./Modal.js";
import {
  conversationReply,
  requestWork,
  visualCapabilityAdvice,
} from "../agent-requests.js";
import { describeDelivery, rationalToSeconds } from "../workbench-state.js";
import {
  availablePlanningModels,
  planningModelKey,
  selectedPlanningModel,
} from "../planning-model.js";
import {
  findActiveMention,
  groupRunEvents,
  stepPromptHistory,
  type DeliveryState,
  type DeliveryStep,
  type GroupedRunEvents,
} from "../workbench-state.js";

export type AgentDockTab = "stream" | "approvals" | "jobs" | "models";
type ModelPolicies = z.infer<typeof ModelPolicyListResultSchema>;

export type { LocalAgentMessage } from "../conversation-feed.js";

export interface QueuedFollowUp {
  id: string;
  text: string;
  input?: StartPlanningRunInput;
  afterRunId?: string;
}

// Row components are memoised so an unrelated studio update (one streamed event,
// a snapshot poll, a composer keystroke) does not reconcile every approval, job
// or message row again. Their callbacks come from the dock's stable handler
// bundle, and the rows keep React's default shallow prop comparison.
const ApprovalCard = React.memo(function ApprovalCard({
  approval: a,
  plan,
  assets,
  onDecide,
  onRevoke,
  onInspect,
}: {
  approval: ApprovalRequest;
  plan?: AcceptedEditPlan;
  assets: readonly SourceAsset[];
  onDecide: (approval: ApprovalRequest, decision: "approve" | "reject") => void;
  onRevoke: (approval: ApprovalRequest) => void;
  onInspect: (approval: ApprovalRequest, adjust?: boolean) => void;
}) {
  const operations = plan ? describeEditPlan(plan, assets) : [];
  const canLocate = a.subjectType === "edit_plan";
  return (
    <article
      className={`ave-stream-card approval ${a.status === "approved" ? "approved" : ""}`}
      aria-label={`${PURPOSE_LABELS[a.purpose]} · ${APPROVAL_LABELS[a.status]}`}
    >
      <div className="ave-stream-head">
        <strong>{PURPOSE_LABELS[a.purpose]}</strong>
        <span
          className={`ave-badge ${a.status === "pending" ? "warn" : a.status === "approved" ? "ok" : ""}`}
        >
          {APPROVAL_LABELS[a.status]}
        </span>
      </div>
      <p className="ave-plan-intent">{plan?.intent ?? a.diffSummary.intent}</p>
      {operations.length ? (
        <ol className="ave-plan-operations">
          {operations.slice(0, 6).map((op, index) => (
            <li key={`${index}-${op.label}`}>
              <span className="ave-operation-index">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div>
                <strong>{op.label}</strong>
                <p>{op.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="ave-status-msg">{a.diffSummary.summary}</p>
      )}
      {operations.length > 6 && (
        <details>
          <summary>其余 {operations.length - 6} 项修改</summary>
          {operations.slice(6).map((op, i) => (
            <p key={i}>
              {op.label} · {op.detail}
            </p>
          ))}
        </details>
      )}
      {a.externalDestinations.length > 0 && (
        <p className="ave-warning">
          本方案涉及外发：{a.externalDestinations.join("、")}
        </p>
      )}
      {plan?.generationRequests.length ? (
        <p className="ave-warning">
          包含生成任务，需要权重和兼容硬件；请确认选区和运行条件。
        </p>
      ) : null}
      {canLocate && (
        <div className="ave-plan-locate">
          <button
            type="button"
            className="ghost sm"
            onClick={() => onInspect(a)}
          >
            定位修改
          </button>
          {a.status === "pending" && a.purpose === "preview" && (
            <button
              type="button"
              className="ghost sm"
              onClick={() => onInspect(a, true)}
            >
              调整范围
            </button>
          )}
        </div>
      )}
      <div className="ave-card-actions">
        {a.status === "pending" && (
          <>
            <button type="button" onClick={() => onDecide(a, "approve")}>
              批准并执行
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => onDecide(a, "reject")}
            >
              拒绝
            </button>
          </>
        )}
        {a.status === "approved" && (
          <button
            type="button"
            className="ghost sm"
            onClick={() => onRevoke(a)}
          >
            撤销审批
          </button>
        )}
      </div>
      <details className="ave-technical">
        <summary>方案详情</summary>
        <p>{a.diffSummary.summary}</p>
        <p>
          审批 {a.approvalId} · 版本 {a.baseTimelineRevision}
        </p>
        <p>费用上限（方案微单位）：{a.generationCostCapMicros}</p>
        {operations.length > 0 && (
          <p>调整范围会载入首段裁剪草稿；原方案不变，修改后需重新提交。</p>
        )}
      </details>
    </article>
  );
});

const DELIVERY_TONE: Record<DeliveryStep["state"], string> = {
  idle: "",
  awaiting_approval: "warn",
  rendering: "accent",
  awaiting_review: "warn",
  awaiting_delivery: "warn",
  ready: "ok",
  rejected: "danger",
  failed: "danger",
};

/**
 * The delivery chain as one line: the operator sees whether the cut is waiting on
 * them (审批), on the daemon (渲染), or on nobody (已就绪) without reading the job
 * cards. States come from `describeDelivery`, never from local optimism.
 */
const DeliveryChainStrip = React.memo(function DeliveryChainStrip({
  delivery,
  onSave,
  onSaveCaptions,
}: {
  delivery: DeliveryState;
  onSave: (job: JobSnapshot) => void;
  onSaveCaptions?: (job: JobSnapshot) => void;
}) {
  return (
    <div
      className="ave-delivery-strip"
      aria-label="交付链路"
      data-testid="delivery-strip"
    >
      {delivery.steps.map((step) => (
        <span
          key={step.purpose}
          className={`ave-delivery-step ${DELIVERY_TONE[step.state]}`}
          data-state={step.state}
          data-testid={`delivery-${step.purpose}`}
          title={`${step.label} · ${step.detail}`}
        >
          {step.label} · {step.detail}
        </span>
      ))}
      {delivery.exportJob && (
        <button
          type="button"
          className="secondary sm"
          onClick={() => onSave(delivery.exportJob!)}
        >
          保存导出文件
        </button>
      )}
      {/* A caption sidecar is a second delivered file, not a report: it saves on
          its own so the media keeps its own download button. */}
      {onSaveCaptions &&
        delivery.exportJob?.artifacts.some(
          (artifact) => artifact.kind === "captions",
        ) && (
          <button
            type="button"
            className="ghost sm"
            onClick={() => onSaveCaptions(delivery.exportJob!)}
          >
            保存字幕文件
          </button>
        )}
    </div>
  );
});

const JobCard = React.memo(function JobCard({
  job: j,
  approvals = [],
  onCancel,
  onRetry,
  onSave,
  onDownload,
  onInspectQa,
}: {
  job: JobSnapshot;
  approvals?: readonly ApprovalRequest[];
  onCancel: (job: JobSnapshot) => void;
  onRetry: (job: JobSnapshot) => void;
  onSave: (job: JobSnapshot) => void;
  onDownload: (job: JobSnapshot) => void;
  onInspectQa: (job: JobSnapshot) => void;
}) {
  const hasPlayableArtifact = j.artifacts.some(
    (a) => a.kind === "export" || a.kind === "candidate",
  );
  const canLoad = canPreviewJob(j);
  const canInspect =
    hasPlayableArtifact &&
    ["awaiting_review", "awaiting_delivery_approval", "completed"].includes(
      j.state,
    );
  const canCancel = ACTIVE_JOB_STATES.has(j.state);
  const progress = jobProgress(j);
  const review = jobReviewDecision(j, approvals);
  return (
    <div
      className="ave-stream-card job"
      data-testid={`job-${j.jobId}`}
      data-state={j.state}
      data-kind={j.kind}
    >
      <div className="ave-stream-head">
        <span>
          {PURPOSE_LABELS[j.kind] ??
            (j.kind === "analysis" ? "素材分析" : "媒体处理")}
        </span>
        <span
          className={`ave-badge ${
            j.state === "completed" || review === "approved"
              ? "ok"
              : j.state === "awaiting_review" ||
                  j.state === "awaiting_delivery_approval"
                ? "warn"
                : j.state === "failed" ||
                    j.state === "cancelled" ||
                    review === "rejected"
                  ? "danger"
                  : "accent"
          }`}
        >
          rev {j.revision}
        </span>
      </div>
      <div>
        <strong>
          {review === "approved"
            ? "本阶段已确认"
            : review === "rejected"
              ? "本阶段已拒绝"
              : review && review !== "pending"
                ? "审批已失效，请查看审批历史"
                : j.state === "awaiting_review"
                  ? "渲染完成，等待你审片"
                  : j.state === "awaiting_delivery_approval"
                    ? "成片已生成，等待交付确认"
                    : (JOB_LABELS[j.state] ?? j.state)}
        </strong>
        {progress !== null && (
          <progress aria-label="任务进度" max={100} value={progress} />
        )}
        {j.error && (
          <p className="ave-error-msg" role="alert">
            {j.error.sanitizedDetail}
          </p>
        )}
        <details className="ave-technical">
          <summary>处理详情</summary>
          <p>{j.phaseDetail}</p>
          <p>
            {j.jobId} · {j.state}
          </p>
        </details>
      </div>
      <div className="ave-card-actions">
        {canLoad && (
          <button
            type="button"
            className="secondary sm"
            onClick={() => onDownload(j)}
          >
            {j.kind === "preview" ? "查看预览" : "查看成片"}
          </button>
        )}
        {canInspect && (
          <button
            type="button"
            className="ghost sm"
            onClick={() => onInspectQa(j)}
          >
            QA 摘要
          </button>
        )}
        {j.kind === "export" &&
          j.state === "completed" &&
          j.artifacts.some((a) => a.kind === "export") && (
            <button
              type="button"
              className="secondary sm"
              onClick={() => onSave(j)}
            >
              保存导出文件
            </button>
          )}
        {j.state === "failed" && j.error?.retryable && (
          <button
            type="button"
            className="secondary sm"
            onClick={() => onRetry(j)}
          >
            重试任务
          </button>
        )}
        {canCancel && (
          <button
            type="button"
            className="danger sm"
            onClick={() => onCancel(j)}
          >
            取消任务
          </button>
        )}
      </div>
    </div>
  );
});

const UserPrompt = React.memo(function UserPrompt({ text }: { text: string }) {
  const body = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const measure = () => {
      const line = parseFloat(getComputedStyle(node).lineHeight);
      if (line > 0) setOverflowing(node.scrollHeight > line * 7 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const reveal = () => setExpanded(true);
    node.addEventListener("beforematch", reveal);
    return () => {
      observer.disconnect();
      node.removeEventListener("beforematch", reveal);
    };
  }, [text]);
  return (
    <div className="ave-user-prompt">
      <div className="ave-user-prompt-body" data-expanded={expanded}>
        <p ref={body}>{text}</p>
      </div>
      {overflowing && (
        <button type="button" className="ghost sm" aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? "收起指令" : "展开完整指令"}
        </button>
      )}
    </div>
  );
});

const MessageRow = React.memo(function MessageRow({
  message: m,
  onOpenLink,
}: {
  message: LocalAgentMessage;
  onOpenLink?: (href: string) => boolean;
}) {
  return (
    <div className={`ave-stream-card ${m.role}`} data-message-id={m.id} data-submission-state={m.submission?.state}>
      <div className="ave-stream-head">
        <span>
          {m.role === "user"
            ? "你"
            : m.role === "assistant"
              ? "AVE Planner"
              : "工作台"}
        </span>
        <span>{m.timestamp}</span>
      </div>
      {m.role === "user" ? (
        <UserPrompt text={m.text} />
      ) : (
        <ChatMarkdown text={m.text} onOpenLink={onOpenLink} />
      )}
      {m.submission && <span className={m.submission.state === "failed" ? "ave-error-msg" : "ave-status-msg"}
        role={m.submission.state === "failed" ? "alert" : "status"}>
        {m.submission.state === "sending" ? "正在提交…" : m.submission.state === "accepted" ? "后台已接收" : `未能提交 · ${m.submission.error}`}
      </span>}
    </div>
  );
});

const RequestCard = React.memo(function RequestCard({
  run,
  liveEvents,
  snapshot,
  capabilities,
  latest,
  conversationOnly = false,
  client,
  onOpenArtifact,
  onOpenLink,
  children,
  onRefresh,
  ...actions
}: {
  run: PlanningRunSummary;
  liveEvents?: EditorEvent[];
  snapshot: ProjectSnapshot;
  capabilities?: CapabilitySet | null;
  latest: boolean;
  conversationOnly?: boolean;
  client?: AveClient | null;
  onOpenArtifact?: (job: JobSnapshot) => void;
  onOpenLink?: (href: string) => boolean;
  children?: React.ReactNode;
  onRefresh?: () => void;
  onInspect?: (approval: ApprovalRequest, adjust?: boolean) => void;
  onDecide: (approval: ApprovalRequest, decision: "approve" | "reject") => void;
  onRevoke: (approval: ApprovalRequest) => void;
  onCancel: (job: JobSnapshot) => void;
  onRetry: (job: JobSnapshot) => void;
  onSave: (job: JobSnapshot) => void;
  onDownload: (job: JobSnapshot) => void;
  onInspectQa: (job: JobSnapshot) => void;
  onSaveCaptions?: (job: JobSnapshot) => void;
}) {
  const [expanded, setExpanded] = useState(latest);
  useEffect(() => {
    if (latest) setExpanded(true);
  }, [latest]);
  const work = useMemo(
    () => requestWork(snapshot, run),
    [snapshot, run],
  );
  const advice = visualCapabilityAdvice(
    capabilities,
    `${run.prompt ?? ""}\n${run.detail ?? ""}`,
  );
  // Older daemons can expose commentary only in the paged execution history.
  // Keep just the recovered public messages when that history is opened.
  const [archivedMessages, setArchivedMessages] = useState<EditorEvent[]>([]);
  const recoverMessages = useCallback((events: EditorEvent[]) => {
    const publicMessages = events.filter((event) => event.type === "agent.message");
    if (publicMessages.length) {
      setArchivedMessages((previous) => mergeRunEvents(previous, publicMessages));
    }
  }, []);
  const reply = useMemo(
    () => conversationReply(snapshot, run, work),
    [snapshot, run, work],
  );
  const { outcome, answer, phase, outputs, automatic } = reply;
  const transcript = useMemo(() => {
    if (!conversationOnly) return undefined;
    const events = archivedMessages.length
      ? mergeRunEvents(archivedMessages, liveEvents ?? [])
      : liveEvents;
    return conversationTranscript(run, events, reply);
  }, [conversationOnly, run, archivedMessages, liveEvents, reply]);
  const [announce, setAnnounce] = useState(false);
  useEffect(() => {
    if (conversationOnly && liveEvents !== undefined) {
      setAnnounce(true);
      if (run.commentary === undefined) recoverMessages(liveEvents);
    }
  }, [conversationOnly, run.commentary, liveEvents, recoverMessages]);
  const asset = snapshot.assets.find((a) => a.assetId === run.scope?.assetId);
  if (transcript) {
    const { items, finalMessageId, showReply } = transcript;
    return (
      <article
        className="ave-stream-card ave-request"
        data-request-id={run.runId}
        aria-label="剪辑请求"
      >
        {run.prompt && (
          <UserPrompt text={run.prompt} />
        )}
        <div
          className="ave-conversation-turns"
          aria-live={announce ? "polite" : "off"}
          aria-relevant="additions"
          aria-atomic="false"
        >
          {items.map((item) =>
            item.kind === "instruction" ? (
              <UserPrompt
                key={`instruction-${item.index}`}
                text={item.instruction.text}
              />
            ) : (
              <div
                className="ave-assistant-stage"
                data-phase="commentary"
                data-commentary-id={item.message.eventId}
                key={item.message.eventId}
              >
                <ChatMarkdown text={item.message.text} onOpenLink={onOpenLink} />
              </div>
            ),
          )}
        </div>
        <RunActivity
          client={client ?? null}
          projectId={snapshot.projectId}
          runId={run.runId}
          liveEvents={liveEvents}
          onHistoricalPage={run.commentary === undefined ? recoverMessages : undefined}
          active={run.state === "running" || run.state === "awaiting_input"}
        />
        {showReply && (
          <div
            className="ave-request-answer"
            role={announce ? "status" : undefined}
            data-phase={phase}
            data-commentary-id={finalMessageId}
          >
            {run.state === "failed" && <p>{outcome.label}</p>}
            <ChatMarkdown text={answer} onOpenLink={onOpenLink} />
          </div>
        )}
        {!automatic &&
          work.jobs
            .filter((job) => canPreviewJob(job))
            .map((job) => (
              <a
                className="ave-chat-file-link"
                key={`preview-${job.jobId}`}
                href={`ave-artifact:${job.jobId}`}
                onClick={(event) => {
                  event.preventDefault();
                  onOpenArtifact?.(job);
                }}
              >
                <Icon name="film" />
                查看预览
              </a>
            ))}
        {outputs.map((job) => (
          <a
            className="ave-chat-file-link"
            key={job.jobId}
            href={`ave-artifact:${job.jobId}`}
            onClick={(event) => {
              event.preventDefault();
              onOpenArtifact?.(job);
            }}
          >
            <Icon name="film" />
            <span>{job.savedFile!.relativePath}</span>
            <span className="ave-status-msg">预览视频</span>
          </a>
        ))}
      </article>
    );
  }
  return (
    <article
      className="ave-stream-card ave-request"
      data-request-id={run.runId}
      aria-label="剪辑请求"
    >
      <div className="ave-stream-head">
        <button
          type="button"
          className="ghost sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {latest ? "当前请求" : "历史请求"} · {expanded ? "收起" : "展开"}
        </button>
        <span className={`ave-badge ${outcome.tone}`}>{outcome.label}</span>
      </div>
      <p className="ave-plan-intent ave-user-prompt">
        {run.prompt ?? "历史请求，未保存原始指令"}
      </p>
      <p className="ave-status-msg">
        {new Date(run.createdAt).toLocaleString("zh-CN", { hour12: false })}
        {run.model
          ? ` · ${run.model.provider} / ${run.model.id}`
          : run.kind === "manual"
            ? " · 直接提交的方案"
            : ""}
      </p>
      {run.scope && (
        <p className="ave-status-msg">
          原素材 {asset?.displayName ?? run.scope.assetId} · 版本{" "}
          {run.scope.expectedRevision} ·{" "}
          {rationalToSeconds(run.scope.sourceRange.start).toFixed(3)} s 起，
          {rationalToSeconds(run.scope.sourceRange.duration).toFixed(3)} s
        </p>
      )}
      {expanded && (
        <>
          {run.instructions?.map((instruction, index) => (
            <p className="ave-plan-intent" key={index}>
              你 · {instruction.kind === "steer" ? "补充要求" : "追问"}：
              {instruction.text}
            </p>
          ))}
          <div className="ave-request-answer" role="status">
            {outcome.text}
          </div>
          {advice.needsVisual && !work.plans.length && (
            <p className="ave-warning">
              {advice.text}{" "}
              模型的文字答复不代表媒体已经执行；后续操作以本机能力、方案与审批为准。
            </p>
          )}
          {work.plans.length > 0 && (
            <DeliveryChainStrip
              delivery={describeDelivery(work)}
              onSave={actions.onSave}
              onSaveCaptions={actions.onSaveCaptions}
            />
          )}
          {work.approvals
            .filter((a) => a.status === "pending")
            .slice(0, 20)
            .map((approval) => (
              <ApprovalCard
                key={approval.approvalId}
                approval={approval}
                plan={
                  work.plans.find(
                    (plan) => plan.planId === approval.subjectId,
                  ) ??
                  work.plans.find((plan) => plan.planHash === approval.planHash)
                }
                assets={snapshot.assets}
                onDecide={actions.onDecide}
                onRevoke={actions.onRevoke}
                onInspect={(a, adjust) => actions.onInspect?.(a, adjust)}
              />
            ))}
          {work.approvals.some((a) => a.status !== "pending") && (
            <details className="ave-technical">
              <summary>
                已处理审批（
                {work.approvals.filter((a) => a.status !== "pending").length}）
              </summary>
              {work.approvals
                .filter((a) => a.status !== "pending")
                .slice(-20)
                .map((approval) => (
                  <ApprovalCard
                    key={approval.approvalId}
                    approval={approval}
                    plan={
                      work.plans.find(
                        (plan) => plan.planId === approval.subjectId,
                      ) ??
                      work.plans.find(
                        (plan) => plan.planHash === approval.planHash,
                      )
                    }
                    assets={snapshot.assets}
                    onDecide={actions.onDecide}
                    onRevoke={actions.onRevoke}
                    onInspect={(a, adjust) => actions.onInspect?.(a, adjust)}
                  />
                ))}
            </details>
          )}
          {work.jobs.slice(-20).map((job) => (
            <JobCard
              key={job.jobId}
              job={job}
              approvals={work.approvals}
              onCancel={actions.onCancel}
              onRetry={actions.onRetry}
              onSave={actions.onSave}
              onDownload={actions.onDownload}
              onInspectQa={actions.onInspectQa}
            />
          ))}
          {(work.approvals.length > 20 || work.jobs.length > 20) && (
            <p className="ave-status-msg">
              本轮更多记录可在审批与任务历史中查看。
            </p>
          )}
          {onRefresh && (
            <button type="button" className="ghost sm" onClick={onRefresh}>
              重新同步结果
            </button>
          )}
          {children}
          <details className="ave-technical">
            <summary>请求详情</summary>
            <p>运行 {run.runId}</p>
            {run.requestId && <p>请求 {run.requestId}</p>}
            {work.plans.map((plan) => (
              <p key={plan.planId}>
                方案 {plan.planId} · 版本 {plan.revision}
              </p>
            ))}
            <p>服务状态 {run.state}；状态来自项目后台。</p>
          </details>
        </>
      )}
    </article>
  );
});

// Boundaries the group list so a re-render that leaves the stream untouched
// (a seek, a snapshot poll) bails out at one element instead of walking every
// tool/plan row again.
const EMPTY_JOBS: JobSnapshot[] = [];


// Autocomplete suggestions rendered at once; the rest are reachable by typing more.
const AUTOCOMPLETE_LIMIT = 12;

// Job cards mounted per page in the jobs tab; 载入更多 appends another page.
const JOB_PAGE = 100;

// Approval cards mounted per page in the approvals tab.
const APPROVAL_PAGE = 100;

const RowsChunk = React.memo(function RowsChunk({
  rows,
}: {
  rows: React.ReactNode;
}) {
  return <>{rows}</>;
});

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

// Renders a long, append-only list as fixed-size memoised chunks: an append only
// re-renders the trailing chunk, so unchanged rows of the stream are handed back
// to React as a handful of stable boundary elements.
function chunkedRows<T>(
  cache: React.RefObject<
    Map<string, { items: readonly T[]; rows: React.ReactElement[] }>
  >,
  items: readonly T[],
  size: number,
  stateKey: (item: T) => string,
  build: (chunk: readonly T[]) => React.ReactElement[],
): React.ReactElement[] {
  const store = cache.current;
  const elements: React.ReactElement[] = [];
  for (let start = 0; start < items.length; start += size) {
    const index = start / size;
    const chunk = items.slice(start, start + size);
    // The chunk identity covers both the item objects and the row-level state
    // (a group being expanded/collapsed) so the cache can never serve a stale
    // subtree.
    const key = `${index}:${chunk.map(stateKey).join("")}`;
    const cached = store.get(key);
    if (cached && sameItems(cached.items, chunk)) {
      elements.push(<RowsChunk key={index} rows={cached.rows} />);
      continue;
    }
    const rows = build(chunk);
    store.set(key, { items: chunk, rows });
    elements.push(<RowsChunk key={index} rows={rows} />);
  }
  if (store.size > (items.length / size + 1) * 4 + 32) {
    const live = new Set<string>();
    for (let start = 0; start < items.length; start += size) {
      const chunk = items.slice(start, start + size);
      live.add(`${start / size}:${chunk.map(stateKey).join("")}`);
    }
    for (const key of store.keys()) if (!live.has(key)) store.delete(key);
  }
  return elements;
}

const SettledRow = React.memo(function SettledRow({
  label,
  seq,
}: {
  label: string;
  seq: string;
}) {
  return (
    <div className="ave-status-msg">
      {label} (#{seq})
    </div>
  );
});

interface AgentDockProps {
  draftKey?: string;
  onOpenArtifact?: (job: JobSnapshot) => void;
  onOpenSource?: (assetId: string) => void;
  width: number | undefined;
  scopeControl?: React.ReactNode;
  hideComposer?: boolean;
  conversationOnly?: boolean;
  onOpenConversation?: () => void;
  focused: boolean;
  onFocus: () => void;
  tab: AgentDockTab;
  onTabChange: (tab: AgentDockTab) => void;
  client: AveClient | null;
  desktopBridge?: ChatGptBridge;
  snapshot: ProjectSnapshot | null;
  capabilities?: CapabilitySet | null;
  capabilitiesError?: string;
  onRefreshCapabilities?: () => void;
  onRefreshRun?: () => void;
  onChooseAsset?: (assetId: string) => void;
  watchingProgram?: boolean;
  sourceConfirmed?: boolean;
  onConfirmSource?: () => void;
  selectedAsset: SourceAsset | undefined;
  startSec: string;
  durSec: string;
  queue: ApprovalRequest[];
  /** Open a plan's source range in the monitors before deciding on it. */
  onInspectApproval?: (approval: ApprovalRequest, adjust?: boolean) => void;
  onDecideApproval: (
    approval: ApprovalRequest,
    decision: "approve" | "reject",
  ) => void;
  onRevokeApproval: (approval: ApprovalRequest) => void;
  onCancelJob: (job: JobSnapshot) => void;
  onRetryJob: (job: JobSnapshot) => void;
  onSaveJobArtifact: (job: JobSnapshot) => void;
  /** Save the delivered caption sidecar, when the export job carries one. */
  onSaveCaptionSidecar: (job: JobSnapshot) => void;
  onDownloadJobArtifact: (job: JobSnapshot) => void;
  onInspectQa: (job: JobSnapshot) => void;
  messages: LocalAgentMessage[];
  runId: string;
  runState: string;
  runStartedAt: number | null;
  runEvents: EditorEvent[];
  runQuestions: RunQuestion[];
  onAnswerQuestion: (questionId: string, answer: string) => void;
  onStopRun: () => void;
  onSteerRun: (text: string) => void | Promise<void>;
  queuedMessages: QueuedFollowUp[];
  onQueueFollowUp: (text: string) => void;
  onSendQueuedNow: (id: string) => void;
  onRemoveQueued: (id: string) => void;
  onSendComposer: (text: string) => void | Promise<void>;
  policies: ModelPolicies | null;
  planningModel?: string;
  onPlanningModelChange?: (key: string) => void;
  onPoliciesChange?: (policies: ModelPolicies) => void;
  onSavePolicy: (
    provider: string,
    modelId: string,
    location: "local" | "cloud",
  ) => Promise<void>;
  onRemovePolicy: (provider: string, modelId: string) => Promise<void>;
  onToggleCloudModels: (allow: boolean) => Promise<void>;
}

const SLASH_HINTS = [
  {
    cmd: "/trim 0 2 保留前2秒",
    key: "trim",
    desc: "按起止秒数提交确定性 FFmpeg 裁剪方案",
  },
  { cmd: "/cuts", key: "cuts", desc: "分析当前素材的场景切点" },
  { cmd: "/waveform", key: "waveform", desc: "提取当前素材的音频波形" },
  { cmd: "/object", key: "object", desc: "开启当前片段的去人/对象编辑闭环" },
  { cmd: "/approve", key: "approve", desc: "批准队列中第一条待审方案并执行" },
  { cmd: "/help", key: "help", desc: "显示全部可用快捷命令" },
];

const ACTIVE_JOB_STATES = new Set([
  "analyzing",
  "rendering_preview",
  "rendering_final",
  "validating",
  "pausing",
  "paused",
]);
const RUNNING_JOB_STATES = new Set(
  [...ACTIVE_JOB_STATES].filter((state) => state !== "paused"),
);
export function AgentDock({
  draftKey,
  onOpenArtifact,
  onOpenSource,
  width,
  scopeControl,
  hideComposer = false,
  conversationOnly = false,
  onOpenConversation,
  focused,
  onFocus,
  tab,
  onTabChange,
  client,
  desktopBridge,
  snapshot,
  capabilities,
  capabilitiesError,
  onRefreshCapabilities,
  onRefreshRun,
  onChooseAsset,
  watchingProgram = false,
  sourceConfirmed = false,
  onConfirmSource,
  selectedAsset,
  startSec,
  durSec,
  queue,
  onInspectApproval,
  onDecideApproval,
  onRevokeApproval,
  onCancelJob,
  onRetryJob,
  onSaveJobArtifact,
  onSaveCaptionSidecar,
  onDownloadJobArtifact,
  onInspectQa,
  messages,
  runId,
  runState,
  runStartedAt,
  runEvents,
  runQuestions,
  onAnswerQuestion,
  onStopRun,
  onSteerRun,
  queuedMessages,
  onQueueFollowUp,
  onSendQueuedNow,
  onRemoveQueued,
  onSendComposer,
  policies,
  planningModel = "",
  onPlanningModelChange,
  onPoliciesChange,
  onSavePolicy,
  onRemovePolicy,
  onToggleCloudModels,
}: AgentDockProps) {
  const [composerText, setComposerText] = useState(() => {
    try {
      return draftKey
        ? (localStorage.getItem(`ave.draft.${draftKey}`) ?? "")
        : "";
    } catch {
      return "";
    }
  });
  useEffect(() => {
    if (!draftKey) return;
    try {
      localStorage.setItem(`ave.draft.${draftKey}`, composerText);
    } catch {}
  }, [draftKey, composerText]);
  const linkContext = useRef({ snapshot, onOpenArtifact, onOpenSource });
  linkContext.current = { snapshot, onOpenArtifact, onOpenSource };
  const openMessageLink = useCallback((href: string) => {
    const { snapshot, onOpenArtifact, onOpenSource } = linkContext.current;
    let path = href;
    try {
      path = decodeURIComponent(href);
    } catch {
      return false;
    }
    const job = snapshot?.jobs.find(
      (job) =>
        job.savedFile &&
        [
          `ave-artifact:${job.jobId}`,
          job.savedFile.relativePath,
          `./${job.savedFile.relativePath}`,
          `${snapshot.workspace?.directory}/${job.savedFile.relativePath}`,
        ].includes(path),
    );
    if (job) {
      onOpenArtifact?.(job);
      return true;
    }
    const asset = snapshot?.assets.find(
      (asset) =>
        asset.displayName === path || `./${asset.displayName}` === path,
    );
    if (asset) {
      onOpenSource?.(asset.assetId);
      return true;
    }
    return false;
  }, []);
  const [composerError, setComposerError] = useState("");
  const [submittingText, setSending] = useState(false);
  const sending = submittingText || messages.some(message => message.submission?.state === "sending");
  // A response can arrive after the operator has switched conversations.
  useEffect(() => {
    if (!draftKey) return;
    const restore = (event: Event) => {
      const details = (event as CustomEvent<{ key: string; text: string }>).detail;
      if (details.key === draftKey) setComposerText(current => current || details.text);
    };
    window.addEventListener("ave:restore-draft", restore);
    return () => window.removeEventListener("ave:restore-draft", restore);
  }, [draftKey]);
  const sendingRef = useRef(false);
  const [approvalFilter, setApprovalFilter] = useState("all");
  const [jobFilter, setJobFilter] = useState("all");
  const [cursorPos, setCursorPos] = useState(0);
  const [acIdx, setAcIdx] = useState(0);
  const [promptHistory, setPromptHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [draftBackup, setDraftBackup] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    {},
  );
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>(
    {},
  );
  const [elapsedSec, setElapsedSec] = useState(0);

  const conversationMessages = useMemo(
    () =>
      conversationOnly
        ? messages.filter((message) => message.role !== "system" && !confirmedSubmission(message, snapshot?.planningRuns ?? []))
        : messages,
    [conversationOnly, messages, snapshot?.planningRuns],
  );
  const requests = snapshot?.planningRuns ?? [];
  const reader = useConversationReader(
    draftKey,
    conversationOnly || tab === "stream",
    { request: requests, message: conversationMessages },
    `${snapshot?.latestSeq ?? ""}/${runEvents.at(-1)?.seq ?? ""}/${runQuestions.length}/${queue.length}`,
  );
  const { streamRef, nearBottom, jumpToBottom } = reader;
  const scrollPositions = useRef<Partial<Record<AgentDockTab, number>>>({});
  const changeTab = (next: AgentDockTab) => {
    if (!conversationOnly && streamRef.current)
      scrollPositions.current[tab] = streamRef.current.scrollTop;
    onTabChange(next);
  };
  useLayoutEffect(() => {
    if (!conversationOnly && tab !== "stream" && streamRef.current)
      streamRef.current.scrollTop = scrollPositions.current[tab] ?? 0;
  }, [tab, conversationOnly]);

  const [providerInput, setProviderInput] = useState("openai-compatible");
  const [modelInput, setModelInput] = useState("");
  const [locationInput, setLocationInput] = useState<"local" | "cloud">(
    "local",
  );
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Stable handler bundle: memoised rows keep their identity across studio
  // re-renders even though the parent passes fresh inline callbacks each time.
  const rowHandlerRef = useRef({
    conversationOnly,
    onTabChange,
    onInspectApproval,
    onDecideApproval,
    onRevokeApproval,
    onCancelJob,
    onRetryJob,
    onSaveJobArtifact,
    onDownloadJobArtifact,
    onInspectQa,
  });
  rowHandlerRef.current.conversationOnly = conversationOnly;
  rowHandlerRef.current.onTabChange = onTabChange;
  rowHandlerRef.current.onInspectApproval = onInspectApproval;
  rowHandlerRef.current.onDecideApproval = onDecideApproval;
  rowHandlerRef.current.onRevokeApproval = onRevokeApproval;
  rowHandlerRef.current.onCancelJob = onCancelJob;
  rowHandlerRef.current.onRetryJob = onRetryJob;
  rowHandlerRef.current.onSaveJobArtifact = onSaveJobArtifact;
  rowHandlerRef.current.onDownloadJobArtifact = onDownloadJobArtifact;
  rowHandlerRef.current.onInspectQa = onInspectQa;
  const rows = useMemo(
    () => ({
      onInspect: (a: ApprovalRequest, adjust?: boolean) => {
        if (rowHandlerRef.current.conversationOnly)
          rowHandlerRef.current.onTabChange("stream");
        rowHandlerRef.current.onInspectApproval?.(a, adjust);
      },
      onDecide: (a: ApprovalRequest, decision: "approve" | "reject") =>
        rowHandlerRef.current.onDecideApproval(a, decision),
      onRevoke: (a: ApprovalRequest) =>
        rowHandlerRef.current.onRevokeApproval(a),
      onCancel: (j: JobSnapshot) => rowHandlerRef.current.onCancelJob(j),
      onRetry: (j: JobSnapshot) => rowHandlerRef.current.onRetryJob(j),
      onSave: (j: JobSnapshot) => rowHandlerRef.current.onSaveJobArtifact(j),
      onDownload: (j: JobSnapshot) => {
        if (rowHandlerRef.current.conversationOnly)
          rowHandlerRef.current.onTabChange("stream");
        rowHandlerRef.current.onDownloadJobArtifact(j);
      },
      onInspectQa: (j: JobSnapshot) => {
        if (rowHandlerRef.current.conversationOnly)
          rowHandlerRef.current.onTabChange("stream");
        rowHandlerRef.current.onInspectQa(j);
      },
    }),
    [],
  );

  // Row *elements* are memoised too: when a list's input identity is unchanged
  // (a streamed event between snapshot polls, a keystroke in the composer) React
  // gets the very same element objects back and skips reconciling those rows.
  const buildApprovalRows = useCallback(
    (chunk: readonly ApprovalRequest[]) =>
      chunk.map((a) => (
        <ApprovalCard
          key={a.approvalId}
          approval={a}
          plan={snapshot?.plans.find(
            (plan) =>
              plan.planHash === a.planHash || plan.planId === a.subjectId,
          )}
          assets={snapshot?.assets ?? []}
          onDecide={rows.onDecide}
          onRevoke={rows.onRevoke}
          onInspect={rows.onInspect}
        />
      )),
    [rows, snapshot?.plans, snapshot?.assets],
  );
  // Same idea as the job preview: the stream surfaces what a human can act on
  // (pending decisions) plus a bounded slice, the approvals tab lists them all.
  // The approvals tab lists the whole queue; mount a page at a time so the tab
  // switch does not create every card in one blocking commit. Pending requests
  // come first, and chunk boundaries anchored at the list start keep earlier
  // pages cached as more are loaded.
  const [approvalPage, setApprovalPage] = useState(APPROVAL_PAGE);
  const filteredApprovals = useMemo(
    () =>
      queue.filter(
        (a) => approvalFilter === "all" || a.status === approvalFilter,
      ),
    [queue, approvalFilter],
  );
  const visibleApprovals = filteredApprovals.slice(0, approvalPage);
  const hiddenApprovals = filteredApprovals.length - visibleApprovals.length;
  const approvalRows = chunkedRows(
    useRef(
      new Map<
        string,
        { items: readonly ApprovalRequest[]; rows: React.ReactElement[] }
      >(),
    ),
    visibleApprovals,
    64,
    () => "",
    buildApprovalRows,
  );
  const buildJobRows = useCallback(
    (chunk: readonly JobSnapshot[]) =>
      chunk.map((j) => (
        <JobCard
          key={j.jobId}
          job={j}
          approvals={snapshot?.approvals}
          onCancel={rows.onCancel}
          onRetry={rows.onRetry}
          onSave={rows.onSave}
          onDownload={rows.onDownload}
          onInspectQa={rows.onInspectQa}
        />
      )),
    [rows, snapshot?.approvals],
  );
  const jobList = snapshot?.jobs ?? EMPTY_JOBS;
  // The jobs tab is the full history, but mounting 1500 cards at once blocks the
  // click that opens it: show a page and load the rest on demand. Chunk boundaries
  // are anchored at the list start, so earlier pages stay cached.
  const [jobPage, setJobPage] = useState(JOB_PAGE);
  const filteredJobs = useMemo(
    () =>
      jobList.filter(
        (j) =>
          jobFilter === "all" ||
          (jobFilter === "running"
            ? RUNNING_JOB_STATES.has(j.state)
            : jobFilter === "waiting"
              ? jobAwaitsUser(j, snapshot?.approvals ?? [])
              : j.state === jobFilter),
      ),
    [jobList, jobFilter, snapshot?.approvals],
  );
  const visibleJobs = filteredJobs.slice(0, jobPage);
  const hiddenJobs = filteredJobs.length - visibleJobs.length;
  const jobChunks = useRef(
    new Map<
      string,
      { items: readonly JobSnapshot[]; rows: React.ReactElement[] }
    >(),
  );
  const jobRows = chunkedRows(
    jobChunks,
    visibleJobs,
    64,
    () => "",
    buildJobRows,
  );
  // The conversation itself is the last unbounded list in the panel: mount the
  // newest messages and let the reader load earlier ones on demand.
  const messagePage = reader.bounds("message");
  const visibleMessages = conversationMessages.slice(messagePage.start, messagePage.end);
  const hiddenMessages = messagePage.start;
  const messageChunks = useRef(
    new Map<
      string,
      { items: readonly LocalAgentMessage[]; rows: React.ReactElement[] }
    >(),
  );
  const messageRows = chunkedRows(
    messageChunks,
    visibleMessages,
    64,
    () => "",
    (chunk) =>
      chunk.map((m) => (
        <MessageRow key={m.id} message={m} onOpenLink={openMessageLink} />
      )),
  );

  const activeRun = runState === "running" || runState === "awaiting_input";

  // Live elapsed timer for fixed-height TurnFooter
  useEffect(() => {
    if (!activeRun || !runStartedAt) {
      setElapsedSec(0);
      return;
    }
    const tick = () =>
      setElapsedSec(
        Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000)),
      );
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [activeRun, runStartedAt]);

  const pendingCount = useMemo(
    () => queue.filter((a) => a.status === "pending").length,
    [queue],
  );
  const runningJobsCount = useMemo(
    () =>
      (snapshot?.jobs ?? []).filter((j) => RUNNING_JOB_STATES.has(j.state))
        .length,
    [snapshot?.jobs],
  );
  const groupedEvents = useMemo(() => groupRunEvents(runEvents), [runEvents]);

  const streamChunks = useRef(
    new Map<
      string,
      { items: readonly GroupedRunEvents[]; rows: React.ReactElement[] }
    >(),
  );
  const streamRows = chunkedRows(
    streamChunks,
    groupedEvents,
    64,
    (grp) => (expandedGroups[grp.id] ? "1" : "0"),
    (chunk) =>
      chunk.map((grp) => {
        if (grp.terminal) {
          return (
            <SettledRow
              key={grp.id}
              label={grp.label}
              seq={grp.events[0]!.seq}
            />
          );
        }
        const open = Boolean(expandedGroups[grp.id]);
        return (
          <div key={grp.id} className="ave-tool-group">
            <button
              type="button"
              className="ave-tool-group-head"
              aria-expanded={open}
              onClick={() =>
                setExpandedGroups((prev) => ({
                  ...prev,
                  [grp.id]: !prev[grp.id],
                }))
              }
            >
              <span>
                {grp.label} · {open ? "收起" : "展开"}
              </span>
              <span>
                #{grp.events[0]!.seq}..#{grp.events.at(-1)!.seq}
              </span>
            </button>
            {open && (
              <div className="ave-tool-group-body">
                {grp.events.map((ev) => (
                  <div key={ev.eventId}>
                    {ev.type} (#{ev.seq})
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      }),
  );

  const availablePolicies = useMemo(
    () => availablePlanningModels(policies),
    [policies],
  );
  const activePolicy = useMemo(
    () => selectedPlanningModel(policies, planningModel),
    [policies, planningModel],
  );

  // Cursor-aware `/` and `@` autocomplete
  const activeMention = useMemo(
    () => findActiveMention(composerText, cursorPos),
    [composerText, cursorPos],
  );

  // A bare "@" matches every asset: keep the menu bounded (a 600-row suggestion
  // list is unusable and costs a full menu of DOM per keystroke) and tell the
  // reader how many more matches a narrower query would reveal.
  const acMatches = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query.toLowerCase();
    if (activeMention.kind === "/") {
      return SLASH_HINTS.filter(
        (s) =>
          (!conversationOnly || s.key !== "approve") &&
          (s.key.includes(q) || s.cmd.toLowerCase().includes(q)),
      ).map((s) => ({ id: s.cmd, insert: s.cmd, label: s.cmd, desc: s.desc }));
    }
    return (snapshot?.assets ?? [])
      .filter((a) => a.displayName.toLowerCase().includes(q))
      .map((a) => ({
        id: a.assetId,
        insert: `@${a.displayName} `,
        label: `@${a.displayName}`,
        desc: `${a.original.bytes} B`,
      }));
  }, [activeMention, snapshot?.assets, conversationOnly]);
  const acItems = useMemo(
    () => acMatches.slice(0, AUTOCOMPLETE_LIMIT),
    [acMatches],
  );
  const acHidden = acMatches.length - acItems.length;

  useEffect(() => {
    setAcIdx(0);
  }, [activeMention?.kind, activeMention?.query]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const currentMentionKey = activeMention
    ? `${activeMention.kind}:${activeMention.start}:${activeMention.end}:${activeMention.query}`
    : null;
  const visibleAcItems =
    currentMentionKey && currentMentionKey === dismissedMentionKey ? [] : acItems;

  const applyAutocomplete = (item: { insert: string }) => {
    if (!activeMention) return;
    const nextPos = activeMention.start + item.insert.length;
    const next =
      composerText.slice(0, activeMention.start) +
      item.insert +
      composerText.slice(activeMention.end);
    setDismissedMentionKey(null);
    setComposerText(next);
    setCursorPos(nextPos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const submitText = async (mode: "send" | "steer" | "queue") => {
    const trimmed = composerText.trim();
    if (!trimmed || sendingRef.current || sending) return;
    sendingRef.current = true;
    setSending(true);
    setComposerError("");
    changeTab("stream");
    setComposerText("");
    setCursorPos(0);
    jumpToBottom();
    try {
      if (mode === "steer") await onSteerRun(trimmed);
      else if (mode === "queue") await onQueueFollowUp(trimmed);
      else await onSendComposer(trimmed);
      setPromptHistory((prev) => [...prev.slice(-29), trimmed]);
      setHistoryIdx(-1);
      setDraftBackup("");
    } catch (error) {
      if (draftKey) {
        try {
          const key = `ave.draft.${draftKey}`;
          if (!localStorage.getItem(key)) localStorage.setItem(key, composerText);
        } catch {}
        window.dispatchEvent(new CustomEvent("ave:restore-draft", { detail: { key: draftKey, text: composerText } }));
      }
      setComposerText(current => current || composerText);
      if (!(error instanceof PlanningSubmissionError))
        setComposerError(error instanceof Error ? error.message : String(error));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  const boundRun = activeRun
    ? requests.find((request) => request.runId === runId)
    : undefined;
  const editingAsset = boundRun?.scope
    ? snapshot?.assets.find(
        (asset) => asset.assetId === boundRun.scope!.assetId,
      )
    : selectedAsset;
  const editingStart = boundRun?.scope
    ? rationalToSeconds(boundRun.scope.sourceRange.start).toFixed(3)
    : startSec;
  const editingDuration = boundRun?.scope
    ? rationalToSeconds(boundRun.scope.sourceRange.duration).toFixed(3)
    : durSec;
  const requestPage = reader.bounds("request");
  const visibleRequests = requests.slice(requestPage.start, requestPage.end);
  const renderRequest = (request: PlanningRunSummary) => snapshot && (
    <RequestCard
      key={request.runId}
      run={request}
      liveEvents={request.runId === runId && (request.state === "running" || request.state === "awaiting_input") ? runEvents : undefined}
      snapshot={snapshot}
      capabilities={capabilities}
      latest={request.runId === requests.at(-1)?.runId}
      conversationOnly={conversationOnly}
      client={client}
      onOpenArtifact={onOpenArtifact}
      onOpenLink={openMessageLink}
      onRefresh={onRefreshRun}
      onInspect={onInspectApproval}
      onDecide={rows.onDecide}
      onRevoke={rows.onRevoke}
      onCancel={rows.onCancel}
      onRetry={rows.onRetry}
      onSave={rows.onSave}
      onSaveCaptions={onSaveCaptionSidecar}
      onDownload={rows.onDownload}
      onInspectQa={rows.onInspectQa}
    >
      {request.runId === runId && (
        <details className="ave-technical">
          <summary>工具与规划步骤</summary>
          {streamRows}
        </details>
      )}
    </RequestCard>
  );
  const advice = visualCapabilityAdvice(capabilities, composerText);

  const hasContent = composerText.trim().length > 0;

  const managementContent = (
    <>
      {tab === "approvals" && (
        <>
          <label className="ave-status-msg">
            审批状态{" "}
            <select
              aria-label="筛选审批状态"
              value={approvalFilter}
              onChange={(e) => {
                setApprovalFilter(e.target.value);
                setApprovalPage(APPROVAL_PAGE);
              }}
            >
              <option value="all">全部历史（{queue.length}）</option>
              <option value="pending">待审</option>
              <option value="approved">已批准</option>
              <option value="rejected">已拒绝</option>
              <option value="revoked">已撤销</option>
              <option value="expired">已过期</option>
              <option value="superseded">已替代</option>
            </select>
          </label>
          <p className="ave-status-msg">
            当前待审 {pendingCount} 条 · 历史 {queue.length} 条
          </p>
          {queue.length === 0 ? (
            <div className="ave-stream-card">
              <p className="ave-status-msg">
                当前没有待审或历史方案审批。提交裁剪方案或通过 Agent
                生成计划后会出现在此处。
              </p>
            </div>
          ) : (
            <>
              {approvalRows}
              {hiddenApprovals > 0 && (
                <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                  <span className="ave-status-msg">
                    已显示 {visibleApprovals.length} / {queue.length} 条审批
                  </span>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() =>
                      setApprovalPage((count) => count + APPROVAL_PAGE)
                    }
                  >
                    载入更多
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {tab === "jobs" && (
        <>
          {snapshot && (
            <DeliveryChainStrip
              delivery={describeDelivery(snapshot)}
              onSave={onSaveJobArtifact}
              onSaveCaptions={onSaveCaptionSidecar}
            />
          )}
          <label className="ave-status-msg">
            任务状态{" "}
            <select
              aria-label="筛选任务状态"
              value={jobFilter}
              onChange={(e) => {
                setJobFilter(e.target.value);
                setJobPage(JOB_PAGE);
              }}
            >
              <option value="all">全部历史（{jobList.length}）</option>
              <option value="running">运行中</option>
              <option value="waiting">等待用户</option>
              <option value="failed">失败</option>
              <option value="completed">已完成</option>
              <option value="cancelled">已取消</option>
            </select>
          </label>
          <p className="ave-status-msg">
            运行 {runningJobsCount} · 等待用户{" "}
            {
              jobList.filter((j) => jobAwaitsUser(j, snapshot?.approvals ?? []))
                .length
            }{" "}
            · 失败 {jobList.filter((j) => j.state === "failed").length} · 已完成{" "}
            {jobList.filter((j) => j.state === "completed").length}
          </p>
          {(snapshot?.jobs.length ?? 0) === 0 ? (
            <div className="ave-stream-card">
              <p className="ave-status-msg">尚无渲染或分析任务。</p>
            </div>
          ) : (
            jobRows
          )}
          {tab === "jobs" && hiddenJobs > 0 && (
            <div className="ave-stream-head" style={{ paddingTop: 2 }}>
              <span className="ave-status-msg">
                已显示 {visibleJobs.length} / {jobList.length} 个任务
              </span>
              <button
                type="button"
                className="ghost sm"
                onClick={() => setJobPage((count) => count + JOB_PAGE)}
              >
                载入更多
              </button>
            </div>
          )}
        </>
      )}

      {tab === "models" && (
        <>
          {desktopBridge?.accountStatus && (
            <ChatGptPanel
              key={snapshot?.projectId ?? "settings"}
              bridge={desktopBridge}
              client={client}
              projectId={snapshot?.projectId}
              onPoliciesChange={onPoliciesChange}
              onModelSelected={(modelId) =>
                onPlanningModelChange?.(JSON.stringify(["chatgpt", modelId]))
              }
            />
          )}

          <div className="ave-stream-card">
            <h3>视觉生成运行条件</h3>
            <p>{capabilitiesError || advice.text}</p>
            <p className="ave-status-msg">{advice.limits}</p>
            {onRefreshCapabilities && (
              <button
                type="button"
                className="secondary sm"
                onClick={onRefreshCapabilities}
              >
                刷新运行条件
              </button>
            )}
            <div className="ave-stream-head">
              <strong>项目 AI 模型</strong>
              <span
                className={`ave-badge ${policies?.allowCloudModels ? "ok" : ""}`}
              >
                {policies?.allowCloudModels ? "允许云模型" : "仅本地策略"}
              </span>
            </div>
            {snapshot ? (
              <>
                <div className="ave-card-actions">
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() =>
                      void onToggleCloudModels(
                        !(policies?.allowCloudModels ?? false),
                      )
                    }
                  >
                    {policies?.allowCloudModels
                      ? "关闭云模型许可"
                      : "允许项目使用云模型"}
                  </button>
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <input
                    value={providerInput}
                    onChange={(e) => setProviderInput(e.target.value)}
                    aria-label="模型服务类型"
                    placeholder="服务类型，如 openai-compatible"
                  />
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      style={{ flex: 1 }}
                      value={modelInput}
                      onChange={(e) => setModelInput(e.target.value)}
                      aria-label="规划模型名称"
                      placeholder="模型名称"
                    />
                    <select
                      aria-label="模型位置"
                      value={locationInput}
                      onChange={(e) =>
                        setLocationInput(e.target.value as "local" | "cloud")
                      }
                    >
                      <option value="local">本地服务</option>
                      <option value="cloud">云端服务</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={
                      savingPolicy ||
                      !providerInput.trim() ||
                      !modelInput.trim()
                    }
                    onClick={() => {
                      setSavingPolicy(true);
                      void onSavePolicy(
                        providerInput.trim(),
                        modelInput.trim(),
                        locationInput,
                      ).finally(() => setSavingPolicy(false));
                    }}
                  >
                    登记模型配置
                  </button>
                </div>

                <p className="ave-status-msg">
                  这里只登记项目许可；模型地址、凭据与服务还需正确配置。登记后不代表连通或具备视觉生成能力。
                </p>
                {(policies?.policies ?? []).length > 0 && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      marginTop: 4,
                    }}
                  >
                    {policies!.policies.map((p) => (
                      <div
                        key={`${p.provider}:${p.modelId}`}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          fontSize: 11,
                          padding: "4px 6px",
                          background: "var(--bg-canvas)",
                          borderRadius: 4,
                        }}
                      >
                        <span>
                          {p.provider}/{p.modelId} ({p.location})
                        </span>
                        <button
                          type="button"
                          className="ghost sm"
                          onClick={() =>
                            void onRemovePolicy(p.provider, p.modelId)
                          }
                        >
                          移除
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p className="ave-status-msg">
                先选择项目，再配置它可以使用的 AI 模型。
              </p>
            )}
          </div>
        </>
      )}
    </>
  );

  return (
    <aside
      className={`ave-panel-frame ave-agent-dock ${focused ? "focused" : ""}`}
      style={{ width }}
      aria-label={conversationOnly ? "AI 对话" : "Agent 对话与审批面板"}
      onPointerDown={onFocus}
    >
      {!conversationOnly && (
        <div className="ave-pane-header">
          <div
            className="ave-pane-tabs"
            role="tablist"
            aria-label="Agent 面板标签"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "stream"}
              className={`ave-pane-tab ${tab === "stream" ? "active" : ""}`}
              onClick={() => {
                changeTab("stream");
                onOpenConversation?.();
              }}
            >
              AI 助手
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "approvals"}
              className={`ave-pane-tab ${tab === "approvals" ? "active" : ""}`}
              onClick={() => changeTab("approvals")}
            >
              审批{pendingCount > 0 ? ` (${pendingCount} 待审)` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "jobs"}
              className={`ave-pane-tab ${tab === "jobs" ? "active" : ""}`}
              onClick={() => changeTab("jobs")}
            >
              任务{runningJobsCount > 0 ? ` (${runningJobsCount} 运行)` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "models"}
              className={`ave-pane-tab ${tab === "models" ? "active" : ""}`}
              onClick={() => changeTab("models")}
            >
              模型
            </button>
          </div>
        </div>
      )}

      <ConversationDisclosureProvider value={reader.disclosures}>
      {(conversationOnly || tab === "stream") && (conversationMessages.length > 0 || requests.length > 0) && (
        <div className="ave-reading-actions">
          {!nearBottom && <button type="button" className="ghost sm ave-scroll-bottom-btn" onClick={jumpToBottom}>回到最新</button>}
          {conversationOnly && <ConversationFinder messages={conversationMessages} requests={requests} snapshot={snapshot} jump={reader.jump} />}
        </div>
      )}
      <div className="ave-agent-stream-wrap">
        <div
          ref={streamRef}
          className="ave-agent-stream"
          onScroll={reader.handleStreamScroll}
        >
          {(conversationOnly || tab === "stream") && (
            <>
              {conversationOnly &&
                conversationMessages.length === 0 &&
                requests.length === 0 && (
                  <p className="ave-empty-hint">你想怎样修改这段视频？</p>
                )}
              {!conversationOnly &&
                messages.length === 0 &&
                queue.length === 0 &&
                (snapshot?.jobs.length ?? 0) === 0 && (
                  <div className="ave-stream-card">
                    <div className="ave-stream-head">
                      <strong>你想怎样修改这段视频？</strong>
                    </div>
                    <p className="ave-status-msg">
                      选中素材与时间范围，描述你的要求。AVE
                      会先提出方案，由你确认后执行。 未配置 AI
                      模型时，仍可使用下方快捷命令或手动裁剪。
                    </p>
                    <div className="ave-quick-actions">
                      <button
                        type="button"
                        className="secondary sm"
                        disabled={!selectedAsset}
                        onClick={() => onSendComposer("/cuts")}
                      >
                        分析切点
                      </button>
                      <button
                        type="button"
                        className="secondary sm"
                        disabled={!selectedAsset}
                        onClick={() => onSendComposer("/waveform")}
                      >
                        提取波形
                      </button>
                    </div>
                  </div>
                )}

              {hiddenMessages > 0 && (
                <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                  <span className="ave-status-msg">
                    已折叠更早的 {hiddenMessages} 条消息
                  </span>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => reader.loadEarlier(["message"])}
                  >
                    载入更早
                  </button>
                </div>
              )}

              {(!conversationOnly || !visibleRequests.length) && messageRows}

              {requestPage.start > 0 && (
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => reader.loadEarlier(["request"])}
                >
                  载入更早请求（剩余 {requestPage.start}
                  ）
                </button>
              )}
              {conversationOnly && visibleRequests.length
                ? chronologicalConversation(visibleMessages, visibleRequests).map(item => item.kind === "request"
                  ? renderRequest(item.run)
                  : <MessageRow key={item.message.id} message={item.message} onOpenLink={openMessageLink} />)
                : visibleRequests.map(renderRequest)}
              {reader.hasNewer && <button type="button" className="ghost sm" onClick={reader.loadNewer}>载入较新记录</button>}
              {!requests.length && runId && (
                <div className="ave-stream-card">
                  <div className="ave-stream-head">
                    <span>规划运行 · {runId.slice(0, 8)}</span>
                    <span
                      className={`ave-badge ${activeRun ? "accent" : "ok"}`}
                    >
                      {runState || "running"}
                    </span>
                  </div>

                  {streamRows}

                  {/* Fixed-height TurnFooter preventing layout jump */}
                  <div className="ave-turn-footer">
                    <span>
                      {activeRun
                        ? `运行中 · ${String(Math.floor(elapsedSec / 60)).padStart(2, "0")}:${String(elapsedSec % 60).padStart(2, "0")}`
                        : `状态: ${runState || "settled"}`}
                    </span>
                    {activeRun && (
                      <button
                        type="button"
                        className="danger sm"
                        onClick={onStopRun}
                      >
                        停止规划
                      </button>
                    )}
                  </div>
                </div>
              )}

              {runQuestions.map((q) => (
                <div key={q.questionId} className="ave-stream-card approval">
                  <div className="ave-stream-head">
                    <span>Planner 澄清提问</span>
                    <span className="ave-badge warn">需要确认</span>
                  </div>
                  <div>{q.text}</div>
                  <div className="ave-card-actions">
                    {q.choices.map((choice) => (
                      <button
                        key={choice}
                        type="button"
                        className="secondary sm"
                        onClick={() => onAnswerQuestion(q.questionId, choice)}
                      >
                        {choice}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: 5 }}>
                    <input
                      style={{ flex: 1 }}
                      value={customAnswers[q.questionId] ?? ""}
                      onChange={(e) =>
                        setCustomAnswers((prev) => ({
                          ...prev,
                          [q.questionId]: e.target.value,
                        }))
                      }
                      placeholder="或输入自定义补充回答…"
                    />
                    <button
                      type="button"
                      className="secondary sm"
                      disabled={!(customAnswers[q.questionId] ?? "").trim()}
                      onClick={() => {
                        const ans = (customAnswers[q.questionId] ?? "").trim();
                        if (!ans) return;
                        setCustomAnswers((prev) => ({
                          ...prev,
                          [q.questionId]: "",
                        }));
                        onAnswerQuestion(q.questionId, ans);
                      }}
                    >
                      提交回答
                    </button>
                  </div>
                </div>
              ))}

              {!conversationOnly &&
                (queue.length > 0 || jobList.length > 0) && (
                  <div className="ave-history-links">
                    <p className="ave-status-msg">
                      项目历史单独保留，未关联的记录不会作为本次请求的结果。
                    </p>
                    <button
                      type="button"
                      className="ghost sm"
                      onClick={() => changeTab("approvals")}
                    >
                      审批历史（{queue.length}）
                      {pendingCount > 0 ? ` · ${pendingCount} 待审` : ""}
                    </button>
                    <button
                      type="button"
                      className="ghost sm"
                      onClick={() => changeTab("jobs")}
                    >
                      任务历史（{jobList.length}）
                    </button>
                  </div>
                )}
            </>
          )}

          {conversationOnly && composerError && (
            <div className="ave-stream-card ave-error-msg" role="alert">
              <ChatMarkdown text={composerError} />
              {watchingProgram && !sourceConfirmed && (
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => {
                    onConfirmSource?.();
                    setComposerError("");
                  }}
                >
                  确认使用原素材选区
                </button>
              )}
            </div>
          )}
          {!conversationOnly && managementContent}
        </div>

      </div>
      </ConversationDisclosureProvider>

      {/* Paseo-inspired Pinned Bottom Composer */}
      <div
        className="ave-composer-wrap"
        data-focus-scope="composer"
        hidden={hideComposer}
      >
        {queuedMessages.length > 0 && (
          <div className="ave-queue-strip" aria-label="排队追问消息">
            {queuedMessages.map((qm) => (
              <div key={qm.id} className="ave-queue-item">
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1,
                  }}
                >
                  排队：{qm.text}
                </span>
                <div style={{ display: "flex", gap: 3 }}>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => {
                      setComposerText(qm.text);
                      onRemoveQueued(qm.id);
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => onSendQueuedNow(qm.id)}
                  >
                    立即发
                  </button>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => onRemoveQueued(qm.id)}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {visibleAcItems.length > 0 && (
          <div
            className="ave-slash-menu"
            role="listbox"
            aria-label="自动补全建议"
          >
            {acHidden > 0 && (
              <div className="ave-status-msg" style={{ padding: "2px 6px" }}>
                还有 {acHidden} 项匹配，继续输入以缩小范围
              </div>
            )}
            {visibleAcItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === acIdx}
                className={`ave-slash-item ${idx === acIdx ? "selected" : ""}`}
                onMouseEnter={() => setAcIdx(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyAutocomplete(item)}
              >
                <code>{item.label}</code>
                <span style={{ color: "var(--text-muted)" }}>{item.desc}</span>
              </button>
            ))}
          </div>
        )}

        {scopeControl}
        <div className="ave-composer">
          {!conversationOnly && boundRun && (
            <p className="ave-status-msg ave-bound-request">
              正在补充本轮请求：{boundRun.prompt ?? "历史请求"}
              。本轮模型和编辑对象已固定，排队追问沿用该上下文。
            </p>
          )}
          {!conversationOnly && snapshot && editingAsset && (
            <details className="ave-composer-target">
              <summary>
                编辑对象：原素材 {editingAsset.displayName} · 版本{" "}
                {boundRun?.scope?.expectedRevision ?? snapshot.revision} ·{" "}
                {editingStart} s 起，{editingDuration} s
              </summary>
              <label>
                选择原素材{" "}
                <select
                  aria-label="本次修改的原素材"
                  value={editingAsset.assetId}
                  disabled={activeRun}
                  onChange={(e) => onChooseAsset?.(e.target.value)}
                >
                  {snapshot.assets.map((asset) => (
                    <option key={asset.assetId} value={asset.assetId}>
                      {asset.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <p className="ave-status-msg">
                成片再次编辑需先将已获准保存的成果重新导入为素材。
              </p>
            </details>
          )}
          {!conversationOnly && watchingProgram && (
            <p className="ave-warning">
              正在观看成片，本次修改对象仍是原素材选区。
              {!sourceConfirmed && (
                <button
                  type="button"
                  className="ghost sm"
                  onClick={onConfirmSource}
                >
                  确认使用原素材选区
                </button>
              )}
            </p>
          )}
          {!conversationOnly && advice.needsVisual && (
            <div className="ave-warning" role="status">
              <p>{capabilitiesError || advice.text}</p>
              <p>{advice.limits}</p>
              <button
                type="button"
                className="ghost sm"
                onClick={() => changeTab("models")}
              >
                查看模型与运行条件
              </button>
            </div>
          )}
          {!conversationOnly && composerError && (
            <p className="ave-error-msg" role="alert">
              {composerError}
            </p>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            aria-label="Agent 剪辑指令"
            value={composerText}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(e) => {
              setDismissedMentionKey(null);
              setComposerText(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setHistoryIdx(-1);
            }}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
            onKeyUp={(e) => {
              if (e.key === "Escape") return;
              setCursorPos(e.currentTarget.selectionStart ?? 0);
            }}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                composingRef.current ||
                e.key === "Process" ||
                e.nativeEvent.keyCode === 229
              )
                return;
              const currentText = e.currentTarget.value;
              // Input can be cleared before a concurrent render retires the old
              // mention menu. Keyboard intent follows the actual input value.
              if (visibleAcItems.length > 0 && currentText !== "") {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setAcIdx((i) => (i + 1) % visibleAcItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAcIdx((i) => (i - 1 + visibleAcItems.length) % visibleAcItems.length);
                  return;
                }
                if (
                  e.key === "Tab" ||
                  (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)
                ) {
                  e.preventDefault();
                  const target = visibleAcItems[acIdx] ?? visibleAcItems[0];
                  if (target) applyAutocomplete(target);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissedMentionKey(currentMentionKey);
                  return;
                }
              }
              if (
                (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                (currentText === "" || historyIdx !== -1)
              ) {
                e.preventDefault();
                if (historyIdx === -1) setDraftBackup(currentText);
                const stepped = stepPromptHistory(
                  promptHistory,
                  historyIdx,
                  e.key === "ArrowUp" ? "up" : "down",
                  draftBackup,
                );
                setHistoryIdx(stepped.nextIndex);
                setComposerText(stepped.text);
                setCursorPos(stepped.text.length);
                return;
              }
              if (
                e.key === "Enter" &&
                (e.metaKey || e.ctrlKey || (conversationOnly && !e.shiftKey))
              ) {
                e.preventDefault();
                submitText(
                  activeRun
                    ? conversationOnly && e.altKey
                      ? "queue"
                      : "steer"
                    : "send",
                );
              }
            }}
            placeholder={
              conversationOnly
                ? "和 AVE 一起工作"
                : selectedAsset
                  ? "描述你想怎样修改，@ 引用素材，/ 查看命令…"
                  : "先导入一段视频，再描述你想怎么修改…"
            }
          />
          <div className="ave-composer-meta">
            {conversationOnly ? (
              <ModelPicker
                key={snapshot?.projectId ?? "no-project"}
                policies={policies}
                value={planningModel}
                onChange={onPlanningModelChange}
                bridge={desktopBridge}
                onSavePolicy={onSavePolicy}
                onToggleCloudModels={onToggleCloudModels}
                onOpenAccounts={() => changeTab("models")}
              />
            ) : (
              <div className="ave-composer-pills">
                {editingAsset ? (
                  <span
                    className="ave-badge accent"
                    title="会发送本项目最近 8 轮已完成对话、指令、元数据与工具结果；原视频留在本机"
                  >
                    @{editingAsset.displayName} [{editingStart}s+
                    {editingDuration}
                    s]
                  </span>
                ) : (
                  <span className="ave-badge">未挂载素材</span>
                )}
                {availablePolicies.length > 0 && onPlanningModelChange && (
                  <select
                    aria-label="当前规划模型"
                    value={activePolicy ? planningModelKey(activePolicy) : ""}
                    onChange={(event) =>
                      onPlanningModelChange(event.target.value)
                    }
                  >
                    {!activePolicy && (
                      <option value="" disabled>
                        已选模型不可用，请重新选择
                      </option>
                    )}
                    {availablePolicies.map((policy) => (
                      <option
                        key={planningModelKey(policy)}
                        value={planningModelKey(policy)}
                      >
                        {policy.provider} / {policy.modelId}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => changeTab("models")}
                  title="点击配置或切换 Planning 模型策略"
                >
                  {activePolicy ? "模型设置" : "配置模型"}
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => {
                    setComposerText("/");
                    setCursorPos(1);
                  }}
                  title="查看快捷指令"
                >
                  /命令
                </button>
              </div>
            )}
            <div style={{ display: "flex", gap: 4 }}>
              {conversationOnly ? (
                <button
                  type="button"
                  className={`ave-send-button ${activeRun && !hasContent ? "danger" : ""}`}
                  aria-label={
                    activeRun && !hasContent
                      ? "停止"
                      : sending
                        ? "正在提交…"
                        : "发送"
                  }
                  disabled={
                    sending || (!activeRun && (!hasContent || !snapshot))
                  }
                  onClick={() => {
                    if (activeRun && !hasContent) onStopRun();
                    else void submitText(activeRun ? "steer" : "send");
                  }}
                >
                  <Icon name={activeRun && !hasContent ? "stop" : "send"} />
                </button>
              ) : activeRun && !hasContent ? (
                <button
                  type="button"
                  className="danger ave-send-button"
                  aria-label="停止"
                  onClick={onStopRun}
                >
                  <Icon name="stop" />
                  <span className="sr-only">停止</span>
                </button>
              ) : activeRun && hasContent ? (
                <>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => submitText("queue")}
                    title="排入追问队列，当前规划结束后自动发送"
                  >
                    排队
                  </button>
                  <button
                    type="button"
                    className="sm"
                    onClick={() => submitText("steer")}
                    title="实时引导正在运行的 Planner"
                  >
                    引导
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ave-send-button"
                  aria-label={sending ? "正在提交…" : "发送"}
                  disabled={!hasContent || !snapshot || sending}
                  onClick={() => submitText("send")}
                >
                  <Icon name="send" />
                  <span className="sr-only">
                    {sending ? "正在提交…" : "发送"}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {conversationOnly && (
        <Modal
          open={tab !== "stream"}
          title={
            tab === "approvals"
              ? "审批"
              : tab === "jobs"
                ? "任务"
                : "模型与授权"
          }
          onClose={() => changeTab("stream")}
        >
          {managementContent}
        </Modal>
      )}
    </aside>
  );
}
