import React, { useMemo, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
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

export type AgentDockTab = "stream" | "approvals" | "jobs" | "models";
type ModelPolicies = z.infer<typeof ModelPolicyListResultSchema>;

export interface LocalAgentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: string;
}

interface AgentDockProps {
  tab: AgentDockTab;
  onTabChange: (tab: AgentDockTab) => void;
  client: AveClient | null;
  desktopBridge?: ChatGptBridge;
  snapshot: ProjectSnapshot | null;
  selectedAsset: SourceAsset | undefined;
  startSec: string;
  durSec: string;
  queue: ApprovalRequest[];
  onDecideApproval: (approval: ApprovalRequest, decision: "approve" | "reject") => void;
  onRevokeApproval: (approval: ApprovalRequest) => void;
  onCancelJob: (job: JobSnapshot) => void;
  onDownloadJobArtifact: (job: JobSnapshot) => void;
  onInspectQa: (job: JobSnapshot) => void;
  messages: LocalAgentMessage[];
  runId: string;
  runState: string;
  runEvents: EditorEvent[];
  runQuestions: RunQuestion[];
  onAnswerQuestion: (questionId: string, answer: string) => void;
  onStopRun: () => void;
  onSendComposer: (text: string) => void;
  policies: ModelPolicies | null;
  onSavePolicy: (provider: string, modelId: string, location: "local" | "cloud") => Promise<void>;
  onRemovePolicy: (provider: string, modelId: string) => Promise<void>;
  onToggleCloudModels: (allow: boolean) => Promise<void>;
}

const SLASH_HINTS = [
  { cmd: "/trim 0 2 保留前2秒", desc: "按起止秒数提交确定性 FFmpeg 裁剪方案" },
  { cmd: "/cuts", desc: "分析当前素材的场景切点" },
  { cmd: "/waveform", desc: "提取当前素材的音频波形" },
  { cmd: "/object", desc: "开启当前片段的去人/对象编辑闭环" },
  { cmd: "/approve", desc: "批准队列中第一条待审方案并执行" },
  { cmd: "/help", desc: "显示全部可用快捷命令" },
];

export function AgentDock({
  tab,
  onTabChange,
  client,
  desktopBridge,
  snapshot,
  selectedAsset,
  startSec,
  durSec,
  queue,
  onDecideApproval,
  onRevokeApproval,
  onCancelJob,
  onDownloadJobArtifact,
  onInspectQa,
  messages,
  runId,
  runState,
  runEvents,
  runQuestions,
  onAnswerQuestion,
  onStopRun,
  onSendComposer,
  policies,
  onSavePolicy,
  onRemovePolicy,
  onToggleCloudModels,
}: AgentDockProps) {
  const [composerText, setComposerText] = useState("");
  const [providerInput, setProviderInput] = useState("openai-compatible");
  const [modelInput, setModelInput] = useState("gpt-4.1-mini");
  const [locationInput, setLocationInput] = useState<"local" | "cloud">("local");
  const [savingPolicy, setSavingPolicy] = useState(false);

  const pendingCount = useMemo(
    () => queue.filter((a) => a.status === "pending").length,
    [queue],
  );
  const activeJobStates = new Set([
    "analyzing",
    "rendering_preview",
    "rendering_final",
    "validating",
    "pausing",
    "paused",
  ]);
  const runningJobsCount = useMemo(
    () => (snapshot?.jobs ?? []).filter((j) => activeJobStates.has(j.state)).length,
    [snapshot?.jobs],
  );
  const showSlashMenu = composerText.startsWith("/") && !composerText.includes(" ");
  const filteredSlashes = useMemo(() => {
    if (!showSlashMenu) return [];
    const q = composerText.toLowerCase();
    return SLASH_HINTS.filter((item) => item.cmd.toLowerCase().startsWith(q));
  }, [composerText, showSlashMenu]);

  const activeRun = runState === "running" || runState === "awaiting_input";

  const handleSubmit = () => {
    const trimmed = composerText.trim();
    if (!trimmed) return;
    setComposerText("");
    onSendComposer(trimmed);
  };

  const renderApprovalCard = (a: ApprovalRequest) => (
    <div
      key={a.approvalId}
      className={`ave-stream-card approval ${a.status === "approved" ? "approved" : ""}`}
    >
      <div className="ave-stream-head">
        <span>审批门禁 · {a.approvalId.slice(0, 8)}</span>
        <span
          className={`ave-badge ${
            a.status === "approved"
              ? "ok"
              : a.status === "pending"
                ? "warn"
                : "danger"
          }`}
        >
          {a.status}
        </span>
      </div>
      <div>
        <strong>{a.purpose}</strong> · {a.status} · {a.diffSummary.summary}
      </div>
      <div className="ave-card-actions">
        {a.status === "pending" && (
          <>
            <button type="button" onClick={() => onDecideApproval(a, "approve")}>
              批准并执行
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => onDecideApproval(a, "reject")}
            >
              拒绝
            </button>
          </>
        )}
        {a.status === "approved" && (
          <button
            type="button"
            className="ghost sm"
            onClick={() => onRevokeApproval(a)}
          >
            撤销审批
          </button>
        )}
      </div>
    </div>
  );

  const renderJobCard = (j: JobSnapshot) => {
    const hasPlayableArtifact = j.artifacts.some(
      (a) => a.kind === "export" || a.kind === "candidate",
    );
    const canLoad =
      hasPlayableArtifact &&
      (j.state === "awaiting_review" ||
        j.state === "awaiting_delivery_approval" ||
        j.state === "completed");
    const canCancel = activeJobStates.has(j.state);
    return (
      <div key={j.jobId} className="ave-stream-card job">
        <div className="ave-stream-head">
          <span>Daemon 任务 · {j.jobId.slice(0, 8)}</span>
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
          <strong>{j.kind}</strong> · {j.state} ({j.phaseDetail ?? ""})
        </div>
        <div className="ave-card-actions">
          {canLoad && (
            <button
              type="button"
              className="secondary sm"
              onClick={() => onDownloadJobArtifact(j)}
            >
              校验并加载成片
            </button>
          )}
          {canLoad && (
            <button
              type="button"
              className="ghost sm"
              onClick={() => onInspectQa(j)}
            >
              QA 摘要
            </button>
          )}
          {canCancel && (
            <button
              type="button"
              className="danger sm"
              onClick={() => onCancelJob(j)}
            >
              取消任务
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside className="ave-agent-dock" aria-label="Agent 对话与审批面板">
      <div className="ave-pane-header">
        <div className="ave-pane-tabs" role="tablist" aria-label="Agent 面板标签">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "stream"}
            className={`ave-pane-tab ${tab === "stream" ? "active" : ""}`}
            onClick={() => onTabChange("stream")}
          >
            Agent 会话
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
            任务 {runningJobsCount > 0 ? `(${runningJobsCount} 运行)` : `(${snapshot?.jobs.length ?? 0})`}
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

      {/* Main Scrollable Stream / Tab Content */}
      <div className="ave-agent-stream">
        {tab === "stream" && (
          <>
            {messages.length === 0 && queue.length === 0 && (snapshot?.jobs.length ?? 0) === 0 && (
              <div className="ave-stream-card">
                <div className="ave-stream-head">
                  <strong>AVE Agent 副驾驶</strong>
                  <span className="ave-badge accent">受控 17 工具</span>
                </div>
                <p className="ave-status-msg">
                  在下方输入自然语言剪辑意图，或使用快捷命令（如 <code>/trim 0 2</code>、
                  <code>/cuts</code>、<code>/waveform</code>、<code>/object</code>
                  ）。所有剪辑方案均经人类审批门禁确认后再交由 FFmpeg / 媒体内核执行。
                </p>
              </div>
            )}

            {messages.map((m) => (
              <div key={m.id} className={`ave-stream-card ${m.role}`}>
                <div className="ave-stream-head">
                  <span>
                    {m.role === "user" ? "你" : m.role === "assistant" ? "AVE Planner" : "工作台"}
                  </span>
                  <span>{m.timestamp}</span>
                </div>
                <div style={{ whiteSpace: "pre-wrap", fontSize: 12.5 }}>{m.text}</div>
              </div>
            ))}

            {runId && (
              <div className="ave-stream-card">
                <div className="ave-stream-head">
                  <span>规划运行 · {runId.slice(0, 8)}</span>
                  <span className={`ave-badge ${activeRun ? "accent" : "ok"}`}>
                    {runState || "running"}
                  </span>
                </div>
                {runEvents.map((ev) => (
                  <div key={ev.eventId} className="ave-stream-card tool">
                    <span>
                      ▸ {ev.type} (#{ev.seq})
                    </span>
                  </div>
                ))}
                {activeRun && (
                  <div className="ave-card-actions">
                    <button type="button" className="danger sm" onClick={onStopRun}>
                      停止规划
                    </button>
                  </div>
                )}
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
              </div>
            ))}

            {queue.length > 0 && (
              <>
                <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                  <span>审批队列 ({queue.length})</span>
                </div>
                {queue.map(renderApprovalCard)}
              </>
            )}

            {(snapshot?.jobs.length ?? 0) > 0 && (
              <>
                <div className="ave-stream-head" style={{ paddingTop: 2 }}>
                  <span>任务与交付 ({snapshot?.jobs.length ?? 0})</span>
                </div>
                {(snapshot?.jobs ?? []).map(renderJobCard)}
              </>
            )}
          </>
        )}

        {tab === "approvals" && (
          <>
            {queue.length === 0 ? (
              <div className="ave-stream-card">
                <p className="ave-status-msg">
                  当前没有待审或历史方案审批。提交裁剪方案或通过 Agent 生成计划后会出现在此处。
                </p>
              </div>
            ) : (
              queue.map(renderApprovalCard)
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
              (snapshot?.jobs ?? []).map(renderJobCard)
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
              />
            )}

            <div className="ave-stream-card">
              <div className="ave-stream-head">
                <strong>项目模型策略（Planning Gateway）</strong>
                <span className={`ave-badge ${policies?.allowCloudModels ? "ok" : ""}`}>
                  {policies?.allowCloudModels ? "允许云模型" : "仅本地策略"}
                </span>
              </div>
              {snapshot ? (
                <>
                  <div className="ave-card-actions">
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => void onToggleCloudModels(!(policies?.allowCloudModels ?? false))}
                    >
                      {policies?.allowCloudModels ? "关闭云模型许可" : "允许项目使用云模型"}
                    </button>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <input
                      value={providerInput}
                      onChange={(e) => setProviderInput(e.target.value)}
                      placeholder="Provider（如 openai-compatible / local）"
                    />
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        style={{ flex: 1 }}
                        value={modelInput}
                        onChange={(e) => setModelInput(e.target.value)}
                        placeholder="模型 ID"
                      />
                      <select
                        value={locationInput}
                        onChange={(e) => setLocationInput(e.target.value as "local" | "cloud")}
                      >
                        <option value="local">local</option>
                        <option value="cloud">cloud</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      disabled={savingPolicy || !providerInput.trim() || !modelInput.trim()}
                      onClick={() => {
                        setSavingPolicy(true);
                        void onSavePolicy(providerInput.trim(), modelInput.trim(), locationInput).finally(
                          () => setSavingPolicy(false),
                        );
                      }}
                    >
                      登记 Planning 策略
                    </button>
                  </div>

                  {(policies?.policies ?? []).length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 4 }}>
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
                            borderRadius: 5,
                          }}
                        >
                          <span>
                            {p.provider}/{p.modelId} ({p.location})
                          </span>
                          <button
                            type="button"
                            className="ghost sm"
                            onClick={() => void onRemovePolicy(p.provider, p.modelId)}
                          >
                            移除
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="ave-status-msg">先选择一个项目以管理模型路由策略。</p>
              )}
            </div>
          </>
        )}
      </div>

      {/* Paseo-style Pinned Bottom Composer */}
      <div className="ave-composer-wrap">
        {filteredSlashes.length > 0 && (
          <div className="ave-slash-menu" role="listbox" aria-label="快捷指令建议">
            {filteredSlashes.map((s) => (
              <button
                key={s.cmd}
                type="button"
                className="ave-slash-item"
                onClick={() => setComposerText(s.cmd)}
              >
                <code>{s.cmd}</code>
                <span style={{ color: "var(--text-muted)" }}>{s.desc}</span>
              </button>
            ))}
          </div>
        )}

        <div className="ave-composer">
          <textarea
            aria-label="Agent 剪辑指令"
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              selectedAsset
                ? `向 AVE Agent 下达剪辑指令，或输入 /trim /cuts /waveform /object… (Ctrl+Enter 发送)`
                : "导入素材后即可使用自然语言或 /命令驱动剪辑…"
            }
          />
          <div className="ave-composer-meta">
            <div className="ave-composer-pills">
              {selectedAsset ? (
                <span className="ave-badge accent" title="仅传递资产引用与区间，原视频留在本地 CAS">
                  @{selectedAsset.displayName} [{startSec}s+{durSec}s]
                </span>
              ) : (
                <span className="ave-badge">未挂载素材</span>
              )}
              <button
                type="button"
                className="ghost sm"
                onClick={() => setComposerText("/")}
                title="查看快捷指令"
              >
                /命令
              </button>
            </div>
            <button
              type="button"
              disabled={!composerText.trim() || !snapshot}
              onClick={handleSubmit}
            >
              发送
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
