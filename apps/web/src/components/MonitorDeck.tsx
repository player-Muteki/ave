import React, { useRef, useState } from "react";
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
import { AudioMeter } from "./AudioMeter.js";
import { HotNumberInput } from "./HotNumberInput.js";

export type RightMonitorTab = "program" | "object" | "qa";

interface MonitorDeckProps {
  client: AveClient | null;
  snapshot: ProjectSnapshot | null;
  selectedAsset: SourceAsset | undefined;
  selectedMetadata: AssetMetadata | null;
  sourceVideoRef: React.RefObject<HTMLVideoElement | null>;
  programVideoRef: React.RefObject<HTMLVideoElement | null>;
  focusedPane: string;
  onFocusPane: (pane: "source" | "program") => void;
  maximizedPane: "none" | "source" | "program";
  sourceMuted: boolean;
  sourcePlaying: boolean;
  programPlaying: boolean;
  onSourcePlayState: (playing: boolean) => void;
  onProgramPlayState: (playing: boolean) => void;
  sourceMediaUrl: string;
  onSourceMediaUrlChange: (url: string) => void;
  shuttleSpeed: number;
  playheadSec: number;
  mediaDurationSec: number;
  onPlayheadChange: (sec: number) => void;
  onSeek: (sec: number) => void;
  onDurationChange: (sec: number) => void;
  trimIntent: string;
  startSec: string;
  durSec: string;
  onTrimIntentChange: (val: string) => void;
  onStartSecChange: (val: string) => void;
  onDurSecChange: (val: string) => void;
  onMarkIn: () => void;
  onMarkOut: () => void;
  onPlayInToOut: () => void;
  onAddMarker: () => void;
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
  programVideoRef,
  focusedPane,
  onFocusPane,
  maximizedPane,
  sourceMuted,
  sourcePlaying,
  programPlaying,
  onSourcePlayState,
  onProgramPlayState,
  sourceMediaUrl,
  onSourceMediaUrlChange,
  shuttleSpeed,
  playheadSec,
  mediaDurationSec,
  onPlayheadChange,
  onSeek,
  onDurationChange,
  trimIntent,
  startSec,
  durSec,
  onTrimIntentChange,
  onStartSecChange,
  onDurSecChange,
  onMarkIn,
  onMarkOut,
  onPlayInToOut,
  onAddMarker,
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
  const [compareMode, setCompareMode] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const compareRef = useRef<HTMLDivElement>(null);

  const assetInfo = selectedAsset ? describeAssetMeta(selectedAsset, selectedMetadata) : null;
  const effectiveDuration = Math.max(
    assetInfo?.durationSec ?? 0,
    mediaDurationSec > 0 ? mediaDurationSec : 0,
    Number.parseFloat(startSec) + Number.parseFloat(durSec) || 0,
    1,
  );
  const fps = assetInfo?.fps ?? 25;
  const parsedStart = Math.max(0, Number.parseFloat(startSec) || 0);
  const parsedDur = Math.max(0.04, Number.parseFloat(durSec) || 2);

  const monitorsClass =
    maximizedPane === "source"
      ? "ave-monitors max-source"
      : maximizedPane === "program"
        ? "ave-monitors max-program"
        : focusRight
          ? "ave-monitors single-right"
          : "ave-monitors";

  const onDragSplit = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const update = (clientX: number) => {
      const box = compareRef.current?.getBoundingClientRect();
      if (!box) return;
      const pct = Math.max(8, Math.min(92, ((clientX - box.left) / Math.max(1, box.width)) * 100));
      setSplitPct(pct);
    };
    const onMove = (ev: PointerEvent) => update(ev.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <section className={monitorsClass} aria-label="双监视器工作区" data-focus-scope="monitor">
      {/* Left: Source Monitor */}
      <div
        className={`ave-panel-frame ${focusedPane === "source" ? "focused" : ""}`}
        aria-label="源监视器"
        onPointerDown={() => onFocusPane("source")}
      >
        <div className="ave-pane-header">
          <div className="ave-pane-tabs">
            <span className="ave-pane-tab active">源监视器 Source</span>
            {selectedAsset && (
              <span className="ave-badge" title={selectedAsset.displayName}>
                {selectedAsset.displayName}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            {shuttleSpeed !== 0 && (
              <span className="ave-badge accent" aria-label="穿梭倍速">
                {shuttleSpeed > 0 ? `+${shuttleSpeed}×` : `${shuttleSpeed}×`}
              </span>
            )}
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
              muted={sourceMuted}
              onTimeUpdate={onPlayheadChange}
              onDurationChange={onDurationChange}
              onPlayStateChange={onSourcePlayState}
              onMediaUrlChange={onSourceMediaUrlChange}
            />
          ) : (
            <div className="ave-monitor-empty">
              <strong>源监视器就绪</strong>
              <span>在左侧素材箱导入或选择一个源视频，支持 J/K/L 穿梭、逐帧步进与三点标记。</span>
            </div>
          )}
        </div>

        <div className="ave-transport">
          {selectedAsset && (
            <div
              className="ave-mini-timeline"
              aria-label="源监视器迷你时间轴"
              title="点击定位播放头，蓝色区间为当前入出点"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                onSeek(ratio * effectiveDuration);
              }}
            >
              <div
                className="ave-mini-range"
                style={{
                  left: `${Math.min(100, (parsedStart / effectiveDuration) * 100)}%`,
                  width: `${Math.max(1.5, Math.min(100, (parsedDur / effectiveDuration) * 100))}%`,
                }}
              />
              <div
                className="ave-mini-playhead"
                style={{ left: `${Math.min(100, (playheadSec / effectiveDuration) * 100)}%` }}
              />
            </div>
          )}

          <div className="ave-transport-row">
            <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
              <span className="ave-timecode" title="当前播放头 SMPTE 时间码">
                {formatTimecode(playheadSec, fps)}
              </span>
              <span className="ave-timecode muted" title="素材总时长">
                / {formatTimecode(assetInfo?.durationSec ?? mediaDurationSec, fps)}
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
                title="后退一帧 (←)"
              >
                -1f
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={onTogglePlay}
                title="播放/暂停 (Space / J K L)"
              >
                {sourcePlaying ? "❚❚" : "▶"}
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={!selectedAsset}
                onClick={() => onStepFrame(1)}
                title="前进一帧 (→)"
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
                <button type="button" disabled={submittingTrim} onClick={onSubmitTrimPlan}>
                  提交裁剪方案
                </button>
              </div>
              <div className="ave-trim-bar">
                <HotNumberInput
                  label="起(s)"
                  ariaLabel="开始秒数"
                  value={startSec}
                  onChange={onStartSecChange}
                  min={0}
                  max={effectiveDuration}
                  step={1 / fps}
                />
                <HotNumberInput
                  label="长(s)"
                  ariaLabel="时长秒数"
                  value={durSec}
                  onChange={onDurSecChange}
                  min={0.04}
                  max={effectiveDuration}
                  step={1 / fps}
                />
                <button
                  type="button"
                  className="secondary sm"
                  disabled={submittingTrim}
                  onClick={onEstimateTimeline}
                  title="调用 video.v1.estimate_timeline 预估输出时长"
                >
                  预估时长
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  disabled={!selectedAsset}
                  onClick={onPlayInToOut}
                  title="试看入点到出点 (Alt+K)"
                >
                  In→Out
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  disabled={!selectedAsset}
                  onClick={onAddMarker}
                  title="在当前位置添加标记 (M)"
                >
                  +M
                </button>
                {sceneCuts && sceneCuts.cuts.length > 0 && (
                  <div className="ave-chips" style={{ marginLeft: "auto" }}>
                    <span className="ave-status-msg">切点:</span>
                    {sceneCuts.cuts.slice(0, 4).map((c) => {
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

      {/* Right: Program Monitor + Comparison View + AudioMeter + Object Edit + QA */}
      <div
        className={`ave-panel-frame ${focusedPane === "program" ? "focused" : ""}`}
        aria-label="成片与对象审片监视器"
        onPointerDown={() => onFocusPane("program")}
      >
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

          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            {selectedAsset && (
              <button type="button" className="secondary sm" onClick={onOpenObjectEdit}>
                新建去人/对象编辑
              </button>
            )}
          </div>
        </div>

        <div
          className="ave-monitor-stage"
          style={rightTab !== "program" ? { justifyContent: "flex-start" } : undefined}
        >
          {rightTab === "program" &&
            (previewUrl ? (
              <div className="ave-program-deck">
                <div className="ave-program-main">
                  {compareMode && sourceMediaUrl ? (
                    <div
                      ref={compareRef}
                      className="ave-compare-wrap"
                      aria-label="原片与成片分屏对比"
                    >
                      <video
                        ref={programVideoRef}
                        src={previewUrl}
                        controls
                        onPlay={() => onProgramPlayState(true)}
                        onPause={() => onProgramPlayState(false)}
                        onEnded={() => onProgramPlayState(false)}
                        style={{ width: "100%", maxHeight: 268 }}
                      />
                      <div
                        className="ave-compare-overlay"
                        style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                      >
                        <video
                          src={sourceMediaUrl}
                          muted
                          playsInline
                          style={{ width: "100%", maxHeight: 268 }}
                        />
                      </div>
                      <span className="ave-compare-tag" style={{ left: 8 }}>
                        SOURCE
                      </span>
                      <span className="ave-compare-tag" style={{ right: 8 }}>
                        PROGRAM
                      </span>
                      <div
                        className="ave-compare-divider"
                        style={{ left: `${splitPct}%` }}
                        role="separator"
                        aria-label="拖动对比分割线"
                        onPointerDown={onDragSplit}
                      />
                    </div>
                  ) : (
                    <video
                      ref={programVideoRef}
                      src={previewUrl}
                      controls
                      onPlay={() => onProgramPlayState(true)}
                      onPause={() => onProgramPlayState(false)}
                      onEnded={() => onProgramPlayState(false)}
                      style={{ width: "100%", maxHeight: 268, borderRadius: 3 }}
                    />
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span className="ave-badge ok">SHA-256 已校验</span>
                    <span
                      className="ave-status-msg"
                      title={previewLabel}
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        flex: 1,
                      }}
                    >
                      {previewLabel}
                    </span>
                    {sourceMediaUrl && (
                      <button
                        type="button"
                        className={`secondary sm ${compareMode ? "active" : ""}`}
                        onClick={() => setCompareMode((v) => !v)}
                        title="开启/关闭 50-50 原片与成片对比视图"
                      >
                        对比 Split
                      </button>
                    )}
                  </div>
                </div>
                <AudioMeter
                  qaSummary={qaSummary}
                  playing={sourcePlaying || programPlaying}
                  muted={sourceMuted && !programPlaying}
                />
              </div>
            ) : (
              <div className="ave-program-deck" style={{ justifyContent: "center" }}>
                <div className="ave-monitor-empty" style={{ flex: 1 }}>
                  <strong>成片审片监视器</strong>
                  <span>提交方案并在右侧审批执行后，可在此 SHA-256 校验播放，或开启 50/50 原片对比视图。</span>
                  {latestRenderJob &&
                    latestRenderJob.artifacts.some(
                      (a) => a.kind === "export" || a.kind === "candidate",
                    ) &&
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
                <AudioMeter
                  qaSummary={qaSummary}
                  playing={sourcePlaying || programPlaying}
                  muted={sourceMuted}
                />
              </div>
            ))}

          {rightTab === "object" && (
            <div className="ave-object-wrap">
              {objectEdits.length === 0 ? (
                <div className="ave-monitor-empty" style={{ margin: "24px auto" }}>
                  <strong>对象编辑工作流（6 态闭环）</strong>
                  <span>
                    选择源素材与入出点范围后，点击右上角「新建去人/对象编辑」启动人物检测、掩码审片与生成闭环。
                  </span>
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
                        <div
                          key={g.gate}
                          style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}
                        >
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
