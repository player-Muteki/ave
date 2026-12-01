import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AcceptedEditPlan,
  ApprovalRequest,
  EditorEvent,
  JobSnapshot,
  ModelPolicyListResultSchema,
  ProjectSnapshot,
  RunQuestion,
  SourceAsset,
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
} from "../review-model.js";
import { Icon } from "./Icon.js";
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

export interface LocalAgentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: string;
}

export interface QueuedFollowUp {
  id: string;
  text: string;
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
  onSaveCaptions: (job: JobSnapshot) => void;
}) {
  return (
    <div className="ave-delivery-strip" aria-label="交付链路" data-testid="delivery-strip">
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
        <button type="button" className="secondary sm" onClick={() => onSave(delivery.exportJob!)}>
          保存导出文件
        </button>
      )}
      {/* A caption sidecar is a second delivered file, not a report: it saves on
          its own so the media keeps its own download button. */}
      {delivery.exportJob?.artifacts.some((artifact) => artifact.kind === "captions") && (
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
  onCancel,
  onRetry,
  onSave,
  onDownload,
  onInspectQa,
}: {
  job: JobSnapshot;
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
            j.state === "completed" || j.state === "awaiting_review"
              ? "ok"
              : j.state === "failed" || j.state === "cancelled"
                ? "danger"
                : "accent"
          }`}
        >
          rev {j.revision}
        </span>
      </div>
      <div>
        <strong>{JOB_LABELS[j.state] ?? j.state}</strong>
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
            校验并加载成片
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

const MessageRow = React.memo(function MessageRow({
  message: m,
}: {
  message: LocalAgentMessage;
}) {
  return (
    <div className={`ave-stream-card ${m.role}`}>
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
      <div style={{ whiteSpace: "pre-wrap", fontSize: 12.5 }}>{m.text}</div>
    </div>
  );
});

// Boundaries the group list so a re-render that leaves the stream untouched
// (a seek, a snapshot poll) bails out at one element instead of walking every
// tool/plan row again.
const EMPTY_JOBS: JobSnapshot[] = [];

// How many job cards the conversation stream shows before deferring the rest to
// the dedicated jobs tab.
const PREVIEW_JOBS = 50;

// Same for the approval queue: the stream surfaces the pending decisions plus a
// bounded slice; the approvals tab still lists every request.
const PREVIEW_APPROVALS = 20;

// Messages mounted by default, and how many more each "载入更早" click adds.
const MESSAGE_WINDOW = 100;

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
      ● {label} (#{seq})
    </div>
  );
});

interface AgentDockProps {
  width: number;
  focused: boolean;
  onFocus: () => void;
  tab: AgentDockTab;
  onTabChange: (tab: AgentDockTab) => void;
  client: AveClient | null;
  desktopBridge?: ChatGptBridge;
  snapshot: ProjectSnapshot | null;
  selectedAsset: SourceAsset | undefined;
  startSec: string;
  durSec: string;
  queue: ApprovalRequest[];
  /** Derived preview → final → export chain of the open project. */
  delivery: DeliveryState;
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
  onSteerRun: (text: string) => void;
  queuedMessages: QueuedFollowUp[];
  onQueueFollowUp: (text: string) => void;
  onSendQueuedNow: (id: string) => void;
  onRemoveQueued: (id: string) => void;
  onSendComposer: (text: string) => void;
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
// Jobs a human still has to act on (running, awaiting a decision, or failed) are
// what the stream preview should surface first; the snapshot carries no creation
// timestamp, so the store's stable order is kept inside each group.
const STREAM_PRIORITY_JOB_STATES = new Set([
  ...ACTIVE_JOB_STATES,
  "awaiting_review",
  "awaiting_delivery_approval",
  "failed",
]);

export function AgentDock({
  width,
  focused,
  onFocus,
  tab,
  onTabChange,
  client,
  desktopBridge,
  snapshot,
  selectedAsset,
  startSec,
  durSec,
  queue,
  delivery,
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
  const [composerText, setComposerText] = useState("");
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

  // Sticky-bottom scroll controller (Paseo bottom-anchor pattern)
  const streamRef = useRef<HTMLDivElement>(null);
  const [stickyBottom, setStickyBottom] = useState(true);
  const [nearBottom, setNearBottom] = useState(true);

  const [providerInput, setProviderInput] = useState("openai-compatible");
  const [modelInput, setModelInput] = useState("");
  const [locationInput, setLocationInput] = useState<"local" | "cloud">(
    "local",
  );
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Stable handler bundle: memoised rows keep their identity across studio
  // re-renders even though the parent passes fresh inline callbacks each time.
  const rowHandlerRef = useRef({
    onInspectApproval,
    onDecideApproval,
    onRevokeApproval,
    onCancelJob,
    onRetryJob,
    onSaveJobArtifact,
    onDownloadJobArtifact,
    onInspectQa,
  });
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
      onInspect: (a: ApprovalRequest, adjust?: boolean) =>
        rowHandlerRef.current.onInspectApproval?.(a, adjust),
      onDecide: (a: ApprovalRequest, decision: "approve" | "reject") =>
        rowHandlerRef.current.onDecideApproval(a, decision),
      onRevoke: (a: ApprovalRequest) =>
        rowHandlerRef.current.onRevokeApproval(a),
      onCancel: (j: JobSnapshot) => rowHandlerRef.current.onCancelJob(j),
      onRetry: (j: JobSnapshot) => rowHandlerRef.current.onRetryJob(j),
      onSave: (j: JobSnapshot) => rowHandlerRef.current.onSaveJobArtifact(j),
      onDownload: (j: JobSnapshot) =>
        rowHandlerRef.current.onDownloadJobArtifact(j),
      onInspectQa: (j: JobSnapshot) => rowHandlerRef.current.onInspectQa(j),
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
  const visibleApprovals =
    queue.length > approvalPage ? queue.slice(0, approvalPage) : queue;
  const hiddenApprovals = queue.length - visibleApprovals.length;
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
  const previewApprovalList = useMemo(() => {
    if (queue.length <= PREVIEW_APPROVALS) return queue;
    const picked: ApprovalRequest[] = [];
    for (const a of queue) {
      if (picked.length >= PREVIEW_APPROVALS) break;
      if (a.status === "pending") picked.push(a);
    }
    for (const a of queue) {
      if (picked.length >= PREVIEW_APPROVALS) break;
      if (a.status !== "pending") picked.push(a);
    }
    return picked;
  }, [queue]);
  const previewApprovalRows = chunkedRows(
    useRef(
      new Map<
        string,
        { items: readonly ApprovalRequest[]; rows: React.ReactElement[] }
      >(),
    ),
    previewApprovalList,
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
          onCancel={rows.onCancel}
          onRetry={rows.onRetry}
          onSave={rows.onSave}
          onDownload={rows.onDownload}
          onInspectQa={rows.onInspectQa}
        />
      )),
    [rows],
  );
  const jobList = snapshot?.jobs ?? EMPTY_JOBS;
  // The conversation stream summarises delivery work instead of mirroring the
  // whole history: it keeps the actionable jobs plus a bounded slice of the rest,
  // while the header shows the true total and the jobs tab lists every job.
  const previewJobList = useMemo(() => {
    if (jobList.length <= PREVIEW_JOBS) return jobList;
    const picked: JobSnapshot[] = [];
    for (const j of jobList) {
      if (picked.length >= PREVIEW_JOBS) break;
      if (STREAM_PRIORITY_JOB_STATES.has(j.state)) picked.push(j);
    }
    for (const j of jobList) {
      if (picked.length >= PREVIEW_JOBS) break;
      if (!STREAM_PRIORITY_JOB_STATES.has(j.state)) picked.push(j);
    }
    return picked;
  }, [jobList]);
  // The jobs tab is the full history, but mounting 1500 cards at once blocks the
  // click that opens it: show a page and load the rest on demand. Chunk boundaries
  // are anchored at the list start, so earlier pages stay cached.
  const [jobPage, setJobPage] = useState(JOB_PAGE);
  const visibleJobs =
    jobList.length > jobPage ? jobList.slice(0, jobPage) : jobList;
  const hiddenJobs = jobList.length - visibleJobs.length;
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
  const previewJobChunks = useRef(
    new Map<
      string,
      { items: readonly JobSnapshot[]; rows: React.ReactElement[] }
    >(),
  );
  const previewJobRows = chunkedRows(
    previewJobChunks,
    previewJobList,
    64,
    () => "",
    buildJobRows,
  );
  // The conversation itself is the last unbounded list in the panel: mount the
  // newest messages and let the reader load earlier ones on demand.
  const [messageWindow, setMessageWindow] = useState(MESSAGE_WINDOW);
  const visibleMessages =
    messages.length > messageWindow ? messages.slice(-messageWindow) : messages;
  const hiddenMessages = messages.length - visibleMessages.length;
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
    (chunk) => chunk.map((m) => <MessageRow key={m.id} message={m} />),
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

  // Auto-stick to bottom when stickyBottom is true
  useEffect(() => {
    if (tab !== "stream" || !stickyBottom) return;
    const el = streamRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    tab,
    stickyBottom,
    messages.length,
    runEvents.length,
    queue.length,
    snapshot?.jobs.length,
  ]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNear = dist <= 24;
    setNearBottom(isNear);
    setStickyBottom(isNear);
  };

  const jumpToBottom = () => {
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setStickyBottom(true);
    setNearBottom(true);
  };

  const pendingCount = useMemo(
    () => queue.filter((a) => a.status === "pending").length,
    [queue],
  );
  const runningJobsCount = useMemo(
    () =>
      (snapshot?.jobs ?? []).filter((j) => ACTIVE_JOB_STATES.has(j.state))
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
                {open ? "▾" : "▸"} {grp.label}
              </span>
              <span>
                #{grp.events[0]!.seq}..#{grp.events.at(-1)!.seq}
              </span>
            </button>
            {open && (
              <div className="ave-tool-group-body">
                {grp.events.map((ev) => (
                  <div key={ev.eventId}>
                    ▸ {ev.type} (#{ev.seq})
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
        (s) => s.key.includes(q) || s.cmd.toLowerCase().includes(q),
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
  }, [activeMention, snapshot?.assets]);
  const acItems = useMemo(
    () => acMatches.slice(0, AUTOCOMPLETE_LIMIT),
    [acMatches],
  );
  const acHidden = acMatches.length - acItems.length;

  useEffect(() => {
    setAcIdx(0);
  }, [activeMention?.kind, activeMention?.query]);

  const applyAutocomplete = (item: { insert: string }) => {
    if (!activeMention) return;
    const next =
      composerText.slice(0, activeMention.start) +
      item.insert +
      composerText.slice(activeMention.end);
    setComposerText(next);
    setCursorPos(activeMention.start + item.insert.length);
  };

  const submitText = (mode: "send" | "steer" | "queue") => {
    const trimmed = composerText.trim();
    if (!trimmed) return;
    setPromptHistory((prev) => [...prev.slice(-29), trimmed]);
    setHistoryIdx(-1);
    setDraftBackup("");
    setComposerText("");
    setCursorPos(0);
    setStickyBottom(true);
    if (mode === "steer") onSteerRun(trimmed);
    else if (mode === "queue") onQueueFollowUp(trimmed);
    else onSendComposer(trimmed);
  };

  const hasContent = composerText.trim().length > 0;

  return (
    <aside
      className={`ave-panel-frame ave-agent-dock ${focused ? "focused" : ""}`}
      style={{ width }}
      aria-label="Agent 对话与审批面板"
      onPointerDown={onFocus}
    >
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
            onClick={() => onTabChange("stream")}
          >
            AI 助手
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "approvals"}
            className={`ave-pane-tab ${tab === "approvals" ? "active" : ""}`}
            onClick={() => onTabChange("approvals")}
          >
            审批 {pendingCount > 0 ? `(${pendingCount})` : `(${queue.length})`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "jobs"}
            className={`ave-pane-tab ${tab === "jobs" ? "active" : ""}`}
            onClick={() => onTabChange("jobs")}
          >
            任务{" "}
            {runningJobsCount > 0
              ? `(${runningJobsCount} 运行)`
              : `(${snapshot?.jobs.length ?? 0})`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "models"}
            className={`ave-pane-tab ${tab === "models" ? "active" : ""}`}
            onClick={() => onTabChange("models")}
          >
            模型
          </button>
        </div>
      </div>

      <div className="ave-agent-stream-wrap">
        <div
          ref={streamRef}
          className="ave-agent-stream"
          onScroll={handleStreamScroll}
        >
          {tab === "stream" && (
            <>
              {messages.length === 0 &&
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
                    onClick={() =>
                      setMessageWindow((count) => count + MESSAGE_WINDOW)
                    }
                  >
                    载入更早
                  </button>
                </div>
              )}

              {messageRows}

              {runId && (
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

              <DeliveryChainStrip
                delivery={delivery}
                onSave={(job) => onSaveJobArtifact(job)}
                onSaveCaptions={onSaveCaptionSidecar}
              />

              {queue.length > 0 && (
                <>
                  <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                    <span>审批队列 ({queue.length})</span>
                  </div>
                  {previewApprovalRows}
                  {queue.length > previewApprovalList.length && (
                    <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                      <span className="ave-status-msg">
                        此处预览 {previewApprovalList.length}{" "}
                        条（优先待审），其余{" "}
                        {queue.length - previewApprovalList.length}{" "}
                        条在「审批」标签
                      </span>
                      <button
                        type="button"
                        className="ghost sm"
                        onClick={() => onTabChange("approvals")}
                      >
                        查看全部 ({queue.length})
                      </button>
                    </div>
                  )}
                </>
              )}

              {(snapshot?.jobs.length ?? 0) > 0 && (
                <>
                  <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                    <span>任务与交付 ({jobList.length})</span>
                  </div>
                  {previewJobRows}
                  {jobList.length > PREVIEW_JOBS && (
                    <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                      <span className="ave-status-msg">
                        此处预览 {previewJobList.length} 条（优先未完成），其余{" "}
                        {jobList.length - previewJobList.length}{" "}
                        条在「任务」标签
                      </span>
                      <button
                        type="button"
                        className="ghost sm"
                        onClick={() => onTabChange("jobs")}
                      >
                        查看全部 ({jobList.length})
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {tab === "approvals" && (
            <>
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
                  assetId={selectedAsset?.assetId}
                  projectRevision={snapshot?.revision}
                  startSec={startSec}
                  durSec={durSec}
                  onPoliciesChange={onPoliciesChange}
                />
              )}

              <div className="ave-stream-card">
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
                            setLocationInput(
                              e.target.value as "local" | "cloud",
                            )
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
        </div>

        {tab === "stream" && !nearBottom && (
          <button
            type="button"
            className="ave-scroll-bottom-btn"
            onClick={jumpToBottom}
            aria-label="回到底部"
          >
            ↓ 回到底部
          </button>
        )}
      </div>

      {/* Paseo-inspired Pinned Bottom Composer */}
      <div className="ave-composer-wrap" data-focus-scope="composer">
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

        {acItems.length > 0 && (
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
            {acItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === acIdx}
                className={`ave-slash-item ${idx === acIdx ? "selected" : ""}`}
                onMouseEnter={() => setAcIdx(idx)}
                onClick={() => applyAutocomplete(item)}
              >
                <code>{item.label}</code>
                <span style={{ color: "var(--text-muted)" }}>{item.desc}</span>
              </button>
            ))}
          </div>
        )}

        <div className="ave-composer">
          <textarea
            aria-label="Agent 剪辑指令"
            value={composerText}
            onChange={(e) => {
              setComposerText(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setHistoryIdx(-1);
            }}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
            onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (acItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setAcIdx((i) => (i + 1) % acItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAcIdx((i) => (i - 1 + acItems.length) % acItems.length);
                  return;
                }
                if (
                  e.key === "Tab" ||
                  (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)
                ) {
                  e.preventDefault();
                  applyAutocomplete(acItems[acIdx]!);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setCursorPos(0);
                  return;
                }
              }
              if (
                (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                (composerText === "" || historyIdx !== -1)
              ) {
                e.preventDefault();
                if (historyIdx === -1) setDraftBackup(composerText);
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
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                submitText(activeRun ? "steer" : "send");
              }
            }}
            placeholder={
              selectedAsset
                ? "向 AVE Agent 下达剪辑指令，输入 @ 引用素材或 / 快捷命令（↑ 召回历史 · Ctrl+Enter 发送）"
                : "先导入一段视频，再描述你想怎么修改…"
            }
          />
          <div className="ave-composer-meta">
            <div className="ave-composer-pills">
              {selectedAsset ? (
                <span
                  className="ave-badge accent"
                  title="仅传递资产引用与区间，原视频留在本地 CAS"
                >
                  @{selectedAsset.displayName} [{startSec}s+{durSec}s]
                </span>
              ) : (
                <span className="ave-badge">未挂载素材</span>
              )}
              {activePolicy && onPlanningModelChange && (
                <select
                  aria-label="当前规划模型"
                  value={planningModelKey(activePolicy)}
                  onChange={(event) =>
                    onPlanningModelChange(event.target.value)
                  }
                >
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
                onClick={() => onTabChange("models")}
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
            <div style={{ display: "flex", gap: 4 }}>
              {activeRun && !hasContent ? (
                <button type="button" className="danger sm" onClick={onStopRun}>
                  停止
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
                  disabled={!hasContent || !snapshot}
                  onClick={() => submitText("send")}
                >
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
