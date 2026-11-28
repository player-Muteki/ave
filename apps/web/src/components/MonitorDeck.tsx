import React from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AssetMetadata,
  EstimateTimelineResult,
  JobSnapshot,
  ListArtifactsResult,
  ObjectEditWorkflow,
  ProjectSnapshot,
  QaSummary,
  SceneCuts,
  SourceAsset,
} from "@ave/contracts";
import { ObjectEditPanel } from "../ObjectEditPanel.js";
import { SourcePreview } from "../SourcePreview.js";
import {
  describeAssetMeta,
  formatBytes,
  formatTimecode,
  secondsToCleanString,
} from "../workbench-state.js";

export type RightMonitorTab = "program" | "object" | "qa";

interface MonitorDeckProps {
  client: AveClient | null;
  snapshot: ProjectSnapshot | null;
  selectedAsset: SourceAsset | undefined;
  selectedMetadata: AssetMetadata | null;
  sourceVideoRef: React.RefObject<HTMLVideoElement | null>;
  playheadSec: number;
  mediaDurationSec: number;
  onPlayheadChange: (sec: number) => void;
  onDurationChange: (sec: number) => void;
  trimIntent: string;
  startSec: string;
  durSec: string;
  onTrimIntentChange: (val: string) => void;
  onStartSecChange: (val: string) => void;
  onDurSecChange: (val: string) => void;
  onMarkIn: () => void;
  onMarkOut: () => void;
  onStepFrame: (delta: number) => void;
  onTogglePlay: () => void;
  submittingTrim: boolean;
  trimFeedback: { assetId: string; message: string };
  timelineEstimate: EstimateTimelineResult | null;
  onEstimateTimeline: () => void;
  onSubmitTrimPlan: () => void;
  sceneCuts: SceneCuts | null;
  onSelectCut: (ptsSec: number) => void;
  rightTab: RightMonitorTab;
  onRightTabChange: (tab: RightMonitorTab) => void;
  previewUrl: string;
  previewLabel: string;
  objectEdits: ObjectEditWorkflow[];
  onOpenObjectEdit: () => void;
  onRefreshProject: (projectId: string) => Promise<void>;
  onStatus: (msg: string) => void;
  latestRenderJob: JobSnapshot | undefined;
  onLoadArtifact: (job: JobSnapshot) => void;
  qaSummary: QaSummary | null;
  artifactsResult: ListArtifactsResult | null;
  onLoadQa: (job: JobSnapshot) => void;
  focusRight: boolean;
}

export function MonitorDeck({
  client,
  snapshot,
  selectedAsset,
  selectedMetadata,
  sourceVideoRef,
  playheadSec,
  mediaDurationSec,
  onPlayheadChange,
  onDurationChange,
  trimIntent,
  startSec,
  durSec,
  onTrimIntentChange,
  onStartSecChange,
  onDurSecChange,
  onMarkIn,
  onMarkOut,
  onStepFrame,
  onTogglePlay,
  submittingTrim,
  trimFeedback,
  timelineEstimate,
  onEstimateTimeline,
  onSubmitTrimPlan,
  sceneCuts,
  onSelectCut,
  rightTab,
  onRightTabChange,
  previewUrl,
  previewLabel,
  objectEdits,
  onOpenObjectEdit,
  onRefreshProject,
  onStatus,
  latestRenderJob,
  onLoadArtifact,
  qaSummary,
  artifactsResult,
  onLoadQa,
  focusRight,
}: MonitorDeckProps) {
  const assetInfo = selectedAsset ? describeAssetMeta(selectedAsset, selectedMetadata) : null;
  const effectiveDuration =
    assetInfo?.durationSec ?? (mediaDurationSec > 0 ? mediaDurationSec : 0);
  const fps = assetInfo?.fps ?? 25;

  return (
    <section
      className={`ave-monitors ${focusRight ? "single-right" : ""}`}
      aria-label="双监视器工作区"
    >
      {/* Left: FilmCraft-style Source Monitor */}
      <div className="ave-monitor-pane" aria-label="源监视器">
        <div className="ave-pane-header">
          <div className="ave-pane-tabs">
            <span className="ave-pane-tab active">源监视器 Source</span>
            {selectedAsset && (
              <span className="ave-badge" title={selectedAsset.displayName}>
                {selectedAsset.displayName}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
            {assetInfo?.width && assetInfo?.height && (
              <span className="ave-badge">
                {assetInfo.width}×{assetInfo.height}
              </span>
            )}
            {assetInfo && <span className="ave-badge">{assetInfo.fps}fps</span>}
          </div>
        </div>

        <div className="ave-monitor-stage">
          {snapshot && selectedAsset && client ? (
            <SourcePreview
              key={`${snapshot.projectId}/${selectedAsset.assetId}`}
              client={client}
              projectId={snapshot.projectId}
              revision={snapshot.revision}
              asset={selectedAsset}
              videoRef={sourceVideoRef}
              onTimeUpdate={onPlayheadChange}
              onDurationChange={onDurationChange}
            />
          ) : (
            <div className="ave-monitor-empty">
              <strong>源监视器就绪</strong>
              <span>在左侧素材箱导入或选择一个源视频，即可精确预览帧、标记入出点与切点。</span>
            </div>
          )}
        </div>

        <div className="ave-transport">
          <div className="ave-transport-row">
            <div style={{ display: "flex", alignItems: "baseline", gap: 5 }}>
              <span className="ave-timecode" title="当前播放头 SMPTE 时间码">
                {formatTimecode(playheadSec, fps)}
              </span>
              <span className="ave-timecode muted" title="素材总时长">
                / {formatTimecode(effectiveDuration, fps)}
              </span>
            </div>

            <div style={{ display: "flex", gap: 3, alignItems: "center" }}>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={onMarkIn}
                title="设为入点 (I)"
              >
                [ 入点
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={() => onStepFrame(-1)}
                title="后退一帧"
              >
                -1f
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={onTogglePlay}
                title="播放/暂停 (Space)"
              >
                ▶/❚❚
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={() => onStepFrame(1)}
                title="前进一帧"
              >
                +1f
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={onMarkOut}
                title="设为出点 (O)"
              >
                出点 ]
              </button>
            </div>
          </div>

          {selectedAsset && (
            <>
              <div className="ave-trim-bar">
                <input
                  className="intent-input"
                  value={trimIntent}
                  onChange={(e) => onTrimIntentChange(e.target.value)}
                  placeholder="剪辑意图（如：保留前 2 秒）"
                />
                <button
                  type="button"
                  disabled={submittingTrim}
                  onClick={onSubmitTrimPlan}
                >
                  提交裁剪方案
                </button>
              </div>
              <div className="ave-trim-bar">
                <label className="ave-field-inline">
                  <span>起(s)</span>
                  <input
                    className="num-input"
                    aria-label="开始秒数"
                    value={startSec}
                    onChange={(e) => onStartSecChange(e.target.value)}
                    title="起始秒"
                  />
                </label>
                <label className="ave-field-inline">
                  <span>长(s)</span>
                  <input
                    className="num-input"
                    aria-label="时长秒数"
                    value={durSec}
                    onChange={(e) => onDurSecChange(e.target.value)}
                    title="时长秒"
                  />
                </label>
                <button
                  type="button"
                  className="secondary sm"
                  disabled={submittingTrim}
                  onClick={onEstimateTimeline}
                  title="调用 video.v1.estimate_timeline 预估输出时长"
                >
                  预估时长
                </button>
                {sceneCuts && sceneCuts.cuts.length > 0 && (
                  <div className="ave-chips" style={{ marginLeft: "auto" }}>
                    <span className="ave-status-msg">切点:</span>
                    {sceneCuts.cuts.slice(0, 5).map((c) => {
                      const sec = Number(c.ptsTime);
                      return (
                        <button
                          key={`${c.frameIndex}-${c.ptsTime}`}
                          type="button"
                          className="secondary sm"
                          onClick={() => onSelectCut(sec)}
                          title={`帧 ${c.frameIndex} · 分数 ${c.score}，点击设为入点`}
                        >
                          {secondsToCleanString(sec, 2)}s
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {trimFeedback.assetId === selectedAsset.assetId && trimFeedback.message && (
                <p role="status" className="ave-status-msg">
                  {trimFeedback.message}
                </p>
              )}

              {timelineEstimate && (
                <div className="ave-chips">
                  <span className={`ave-badge ${timelineEstimate.valid ? "ok" : "danger"}`}>
                    预估 {timelineEstimate.effectiveMainDurationSeconds}s ·{" "}
                    {timelineEstimate.mainTrackSegments} 段
                  </span>
                  {timelineEstimate.warnings?.map((w) => (
                    <span key={w} className="ave-badge warn">
                      {w}
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Right: Program Monitor + Object Edit Copilot + QA Inspector */}
      <div className="ave-monitor-pane" aria-label="成片与对象审片监视器">
        <div className="ave-pane-header">
          <div className="ave-pane-tabs" role="tablist" aria-label="右监视器视图">
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === "program"}
              className={`ave-pane-tab ${rightTab === "program" ? "active" : ""}`}
              onClick={() => onRightTabChange("program")}
            >
              成片 Program
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === "object"}
              className={`ave-pane-tab ${rightTab === "object" ? "active" : ""}`}
              onClick={() => onRightTabChange("object")}
            >
              对象编辑 ({objectEdits.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === "qa"}
              className={`ave-pane-tab ${rightTab === "qa" ? "active" : ""}`}
              onClick={() => {
                onRightTabChange("qa");
                if (latestRenderJob) onLoadQa(latestRenderJob);
              }}
            >
              QA 与产物
            </button>
          </div>

          {selectedAsset && (
            <button
              type="button"
              className="secondary sm"
              onClick={onOpenObjectEdit}
            >
              新建去人/对象编辑
            </button>
          )}
        </div>

        <div className="ave-monitor-stage" style={rightTab !== "program" ? { justifyContent: "flex-start" } : undefined}>
          {rightTab === "program" && (
            previewUrl ? (
              <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 8 }}>
                <video src={previewUrl} controls style={{ width: "100%", maxHeight: 280, borderRadius: 6 }} />
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span className="ave-badge ok">SHA-256 已校验</span>
                  <span
                    className="ave-status-msg"
                    title={previewLabel}
                    style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}
                  >
                    {previewLabel}
                  </span>
                </div>
              </div>
            ) : (
              <div className="ave-monitor-empty">
                <strong>成片审片监视器</strong>
                <span>提交方案并在右侧审批执行后，可在此 SHA-256 校验并播放预览/成品视频。</span>
                {latestRenderJob &&
                  (latestRenderJob.state === "awaiting_review" ||
                    latestRenderJob.state === "awaiting_delivery_approval" ||
                    latestRenderJob.state === "completed") && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => onLoadArtifact(latestRenderJob)}
                    >
                      加载最新成片 ({latestRenderJob.kind})
                    </button>
                  )}
              </div>
            )
          )}

          {rightTab === "object" && (
            <div className="ave-object-wrap">
              {objectEdits.length === 0 ? (
                <div className="ave-monitor-empty" style={{ margin: "24px auto" }}>
                  <strong>对象编辑工作流（6 态闭环）</strong>
                  <span>选择源素材与入出点范围后，点击右上角「新建去人/对象编辑」启动人物检测、掩码审片与生成闭环。</span>
                </div>
              ) : (
                client &&
                snapshot &&
                objectEdits.map((oe) => (
                  <ObjectEditPanel
                    key={oe.workflowId}
                    client={client}
                    snapshot={snapshot}
                    workflow={oe}
                    refresh={onRefreshProject}
                    status={onStatus}
                  />
                ))
              )}
            </div>
          )}

          {rightTab === "qa" && (
            <div className="ave-object-wrap">
              {!latestRenderJob ? (
                <div className="ave-monitor-empty" style={{ margin: "24px auto" }}>
                  <strong>尚无渲染任务</strong>
                  <span>完成一次预览或成片渲染后，可在此查看响度、流参数、QA 门禁与 CAS 产物哈希。</span>
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span className="ave-status-msg">
                      任务 {latestRenderJob.kind} · {latestRenderJob.state}
                    </span>
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => onLoadQa(latestRenderJob)}
                    >
                      刷新 QA & 产物
                    </button>
                  </div>

                  {qaSummary && (
                    <div className="ave-stream-card">
                      <div className="ave-stream-head">
                        <strong>QA 门禁摘要</strong>
                        <span className="ave-badge">rev {qaSummary.revision}</span>
                      </div>
                      <div className="ave-chips">
                        {qaSummary.durationSeconds && (
                          <span className="ave-badge accent">时长 {qaSummary.durationSeconds}s</span>
                        )}
                        {qaSummary.audioLoudness && (
                          <span className="ave-badge ok">
                            响度 {qaSummary.audioLoudness.meanVolumeDb} dB / 峰值{" "}
                            {qaSummary.audioLoudness.maxVolumeDb} dB
                          </span>
                        )}
                      </div>
                      {qaSummary.gates.map((g) => (
                        <div key={g.gate} style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                          <span>{g.gate}</span>
                          <span className={`ave-badge ${g.status === "pass" ? "ok" : "warn"}`}>
                            {g.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {artifactsResult && (
                    <div className="ave-stream-card">
                      <div className="ave-stream-head">
                        <strong>产物清单 ({artifactsResult.artifactCount})</strong>
                      </div>
                      {artifactsResult.artifacts.map((art) => (
                        <div
                          key={art.artifactId}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 8,
                            fontSize: 11,
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span>
                            {art.kind} · {art.mediaType}
                          </span>
                          <span style={{ color: "var(--text-muted)" }}>
                            {formatBytes(art.sizeBytes)} · {art.sha256.slice(0, 10)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
