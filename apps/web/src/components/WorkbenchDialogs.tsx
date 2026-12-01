import React from "react";
import type {
  ApprovalRequest,
  CapabilitySet,
  JobSnapshot,
  ProjectSnapshot,
} from "@ave/contracts";
import {
  APPROVAL_LABELS,
  JOB_LABELS,
  PURPOSE_LABELS,
  jobProgress,
  canPreviewJob,
  describeEditPlan,
} from "../review-model.js";
import { Modal } from "./Modal.js";

export function SettingsDialog({
  tabSwitch = true,
  onTabSwitchChange,
  open,
  onClose,
  capabilities,
  connected,
  onModels,
}: {
  tabSwitch?: boolean;
  onTabSwitchChange?: (value: boolean) => void;
  open: boolean;
  onClose: () => void;
  capabilities: CapabilitySet | null;
  connected: boolean;
  onModels: () => void;
}) {
  return (
    <Modal open={open} title="应用设置" onClose={onClose}>
      <section className="ave-settings-section">
        <h3>运行环境</h3>
        <dl className="ave-facts">
          <div>
            <dt>项目后台</dt>
            <dd>{connected ? "已连接" : "未连接"}</dd>
          </div>
          {capabilities?.deterministicBackends
            .filter((backend) => backend.id === "ffmpeg")
            .map((backend) => (
              <div key={backend.id}>
                <dt>本地剪辑引擎 · FFmpeg</dt>
                <dd>{backend.available ? "已就绪（后台检测）" : "暂不可用"}</dd>
              </div>
            ))}
        </dl>
        <details>
          <summary>引擎检测详情</summary>
          {capabilities?.deterministicBackends.map((backend) => (
            <p key={backend.id}>
              {backend.id} · {backend.version ?? backend.reason ?? "未报告版本"}
            </p>
          ))}
        </details>
      </section>
      <section className="ave-settings-section">
        <h3>AI 模型与授权</h3>
        <p>为项目配置规划模型和云端使用许可。登记模型名称不代表服务已连通。</p>
        <button type="button" onClick={onModels}>
          配置项目模型
        </button>
      </section>
      <section className="ave-settings-section">
        <h3>人物与局部生成</h3>
        <p>
          SAM2 / VACE 需要运行依赖、模型权重和兼容硬件。注册配置不是 GPU
          运行证明，Apple Silicon 安装环境不能据此认定具备 CUDA 推理能力。
        </p>
        <p>
          当前生成流程限定一个目标、连续九帧。实际不可用原因由执行服务返回。
        </p>
        <details>
          <summary>查看接口声明的模型配置</summary>
          <ul>
            {capabilities?.workerProfiles.map((profile) => (
              <li key={profile.profileId}>
                {profile.profileId} · {profile.engine}（未在此界面执行环境检测）
              </li>
            ))}
          </ul>
        </details>
      </section>
      <section className="ave-settings-section">
        <h3>快捷操作</h3>
        <label className="ave-preference-row">
          <span>Tab 切换工作模式</span>
          <input
            type="checkbox"
            checked={tabSwitch}
            onChange={(event) => onTabSwitchChange?.(event.target.checked)}
          />
        </label>
        <p>
          开启后，非输入状态下按 Tab 切换 AI 工作台与手动剪辑。关闭后恢复原生
          Tab 焦点导航。输入框、中文输入和弹窗始终保留原有行为。
        </p>
        <p>
          Space 播放 / 暂停 · I / O 入出点 · 左右方向键逐帧 · M 标记 · S 吸附 ·
          ⌘ / Ctrl K 命令面板。
        </p>
        <p>时间线 M 是试听静音，不改变导出声音。导出修改必须进入方案审批。</p>
      </section>
    </Modal>
  );
}

export function DeliveryDialog({
  open,
  onClose,
  snapshot,
  onDecide,
  onPreview,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  snapshot: ProjectSnapshot | null;
  onDecide: (approval: ApprovalRequest, decision: "approve" | "reject") => void;
  onPreview: (job: JobSnapshot) => void;
  onSave: (job: JobSnapshot) => void;
}) {
  const pending =
    snapshot?.approvals.filter(
      (a) => a.status === "pending" && a.purpose !== "input",
    ) ?? [];
  const jobs =
    snapshot?.jobs.filter((job) =>
      ["preview", "final", "export"].includes(job.kind),
    ) ?? [];
  const exports = jobs.filter(
    (job) =>
      job.kind === "export" &&
      job.state === "completed" &&
      job.artifacts.some((a) => a.kind === "export"),
  );
  return (
    <Modal open={open} title="审片与导出" onClose={onClose}>
      <p className="ave-dialog-lede">
        预览确认后生成成片，再批准交付。导出前会校验文件完整性。
      </p>
      {!snapshot?.assets.length && (
        <p className="ave-empty-hint">先建立项目并导入视频，再提交剪辑方案。</p>
      )}
      {snapshot?.assets.length !== 0 &&
        jobs.length === 0 &&
        pending.length === 0 && (
          <p className="ave-empty-hint">
            尚无可导出的成片。选择素材范围，提交裁剪方案后在这里确认执行。
          </p>
        )}
      {pending.map((a) => {
        const plan = snapshot?.plans.find(
          (plan) => plan.planHash === (a.planHash ?? a.subjectHash),
        );
        const operations = plan
          ? describeEditPlan(plan, snapshot?.assets ?? [])
          : [];
        return (
          <section key={a.approvalId} className="ave-delivery-row">
            <div>
              <strong>{PURPOSE_LABELS[a.purpose]}</strong>
              <span className="ave-status-msg">
                {APPROVAL_LABELS[a.status]}
              </span>
            </div>
            <p>{plan?.intent ?? a.diffSummary.intent}</p>
            {operations.map((operation, index) => (
              <p key={index}>
                {String(index + 1).padStart(2, "0")} · {operation.label}：
                {operation.detail}
              </p>
            ))}
            {a.externalDestinations.length > 0 && (
              <p className="ave-warning">
                涉及外发：{a.externalDestinations.join("、")}
              </p>
            )}
            <details>
              <summary>方案详情</summary>
              <p>{a.diffSummary.summary}</p>
              <p>费用上限（方案微单位）：{a.generationCostCapMicros}</p>
            </details>
            <div className="ave-card-actions">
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
            </div>
          </section>
        );
      })}
      {jobs
        .slice(-12)
        .reverse()
        .map((job) => {
          const progress = jobProgress(job);
          const deliveryApproved = snapshot?.approvals.some(
            (approval) =>
              approval.subjectId === job.jobId &&
              approval.purpose === "export" &&
              approval.status === "approved",
          );
          return (
            <section key={job.jobId} className="ave-delivery-row">
              <div>
                <strong>{PURPOSE_LABELS[job.kind] ?? job.kind}</strong>
                <span>{JOB_LABELS[job.state] ?? job.state}</span>
              </div>
              {progress !== null && (
                <progress aria-label="处理进度" value={progress} max={100} />
              )}
              {job.error && (
                <p role="alert" className="ave-error-msg">
                  {job.error.sanitizedDetail}
                </p>
              )}
              {job.kind === "final" &&
                job.state === "awaiting_delivery_approval" && (
                  <p>
                    {deliveryApproved
                      ? "此渲染记录已获交付批准；导出文件见交付任务。"
                      : "交付获批后可下载成片；此前可以继续查看已有预览。"}
                  </p>
                )}
              <details className="ave-technical">
                <summary>处理详情</summary>
                <p>{job.phaseDetail}</p>
              </details>
              {canPreviewJob(job) && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    onPreview(job);
                    onClose();
                  }}
                >
                  查看处理结果
                </button>
              )}
            </section>
          );
        })}
      {exports.map((job) => (
        <button
          key={job.jobId}
          type="button"
          className="ave-save-export"
          onClick={() => onSave(job)}
        >
          保存导出文件 · {job.jobId.slice(0, 8)}
        </button>
      ))}
    </Modal>
  );
}
