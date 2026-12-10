import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AcceptedEditPlan,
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
import { canPreviewJob } from "../review-model.js";
import { SourcePreview } from "../SourcePreview.js";
import {
  describeAssetMeta,
  formatBytes,
  formatTimecode,
  secondsToCleanString,
} from "../workbench-state.js";
import { Icon } from "./Icon.js";
import { AudioMeter } from "./AudioMeter.js";
import { HotNumberInput } from "./HotNumberInput.js";
import { PreviewTransport } from "./PreviewTransport.js";

export type RightMonitorTab = "program" | "object" | "qa";

interface MonitorDeckProps {
  mode?: "ai" | "manual";
  onClosePreview?: () => void;
  onViewChange?: (view: "source" | RightMonitorTab) => void;
  sourceRequest: number;
  inspectionTime?: number;
  onThumbnail: (assetId: string, url: string) => void;
  onImport: () => void;
  onShowModels: () => void;
  previewPlan?: AcceptedEditPlan;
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
  previewRead?: { job: JobSnapshot; error?: string } | null;
  onLeaveProgram?: () => void;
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

export function MonitorDeck(p: MonitorDeckProps) {
  const monitor = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = monitor.current;
    if (!el || p.mode !== "manual") return;
    const update = () => setWide(window.innerWidth > 1360 && el.clientWidth >= 880);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [p.mode]);
  const [view, setView] = useState<"source" | RightMonitorTab>("source");
  useEffect(() => {
    p.onViewChange?.(view);
  }, [view, p.onViewChange]);
  useEffect(() => {
    setView("source");
  }, [p.sourceRequest]);
  const modeViews = useRef({ ai: "source", manual: "source" } as Record<
    "ai" | "manual",
    typeof view
  >);
  const previousMode = useRef(p.mode ?? "ai");
  useEffect(() => {
    const next = p.mode ?? "ai";
    modeViews.current[previousMode.current] = view;
    previousMode.current = next;
    setView(modeViews.current[next]);
    comparison.current?.pause();
  }, [p.mode]);
  const dual =
    p.mode === "manual" &&
    wide &&
    p.maximizedPane === "none" &&
    (view === "source" || view === "program");
  const [compareMode, setCompareMode] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const comparison = useRef<HTMLVideoElement>(null);
  const split = useRef<HTMLDivElement>(null);
  const info = p.selectedAsset
    ? describeAssetMeta(p.selectedAsset, p.selectedMetadata)
    : null;
  const fps = info?.fps ?? 25;
  const duration = Math.max(info?.durationSec ?? p.mediaDurationSec, 1);
  const trim = p.previewPlan?.trimOperations[0];
  const canCompare = Boolean(
    trim &&
    p.previewPlan?.trimOperations.length === 1 &&
    trim.source.assetId === p.selectedAsset?.assetId &&
    !p.previewPlan.transformOperations.length &&
    !p.previewPlan.transitionOperations.length,
  );
  const sourceOffset = trim
    ? Number(trim.sourceRange.start.num) / Number(trim.sourceRange.start.den)
    : 0;
  const syncComparison = () => {
    const source = comparison.current,
      program = p.programVideoRef.current;
    if (!source || !program || !source.readyState) return;
    const rawPos = sourceOffset + program.currentTime;
    const maxPos =
      Number.isFinite(source.duration) && source.duration > 0
        ? Math.max(0, source.duration - 1e-3)
        : rawPos;
    const position = Math.max(0, Math.min(rawPos, maxPos));
    if (Math.abs(source.currentTime - position) > 0.06)
      source.currentTime = position;
    source.playbackRate = program.playbackRate;
    if (program.paused || (Number.isFinite(source.duration) && rawPos >= source.duration)) {
      source.pause();
    } else if (source.paused) {
      void source.play().catch(() => {});
    }
  };
  useEffect(() => {
    if (p.rightTab !== "program") setView(p.rightTab);
  }, [p.rightTab]);
  useLayoutEffect(() => {
    if (p.previewRead || p.previewUrl) {
      setView("program");
      setCompareMode(false);
    }
  }, [p.previewRead, p.previewUrl]);
  useEffect(() => {
    if (p.maximizedPane !== "none")
      setView(p.maximizedPane === "source" ? "source" : "program");
  }, [p.maximizedPane]);
  useEffect(() => {
    if (p.focusRight) setView("object");
  }, [p.focusRight]);
  useEffect(() => {
    if (!canCompare || !p.sourceMediaUrl) setCompareMode(false);
  }, [canCompare, p.sourceMediaUrl]);
  useEffect(() => {
    if (!dual) {
      if (view !== "source") p.sourceVideoRef.current?.pause();
      if (view !== "program") {
        p.programVideoRef.current?.pause();
        comparison.current?.pause();
      }
    }
  }, [dual, view, p.mode]);
  const changeView = (next: typeof view) => {
    if (next !== "program") p.onLeaveProgram?.();
    p.sourceVideoRef.current?.pause();
    p.programVideoRef.current?.pause();
    comparison.current?.pause();
    setView(next);
    if (next !== "source") p.onRightTabChange(next);
  };
  const dragSplit = (event: React.PointerEvent) => {
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
  };
  const playableJob =
    p.snapshot?.jobs.find(
      (job) => job.kind === "export" && canPreviewJob(job),
    ) ?? p.snapshot?.jobs.findLast(canPreviewJob);
  return (
    <section
      ref={monitor}
      className="ave-monitors"
      data-dual={dual}
      aria-label="视频预览工作区"
      data-focus-scope="monitor"
    >
      <header className="ave-pane-header ave-monitor-nav">
        {p.mode === "ai" && (
          <div className="ave-preview-file-header">
            <Icon name="film" />
            <span
              title={
                view === "source"
                  ? p.selectedAsset?.displayName
                  : p.previewLabel
              }
            >
              {view === "source"
                ? (p.selectedAsset?.displayName ?? "视频预览")
                : p.previewLabel || "生成的视频"}
            </span>
            <button
              type="button"
              className="ghost icon-button"
              aria-label="关闭文件预览"
              onClick={p.onClosePreview}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
        <div
          className="ave-pane-tabs"
          role="tablist"
          aria-label="监视器视图"
          hidden={p.mode === "ai"}
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === "source"}
            className={`ave-pane-tab ${view === "source" ? "active" : ""}`}
            onClick={() => changeView("source")}
          >
            源素材
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "program"}
            className={`ave-pane-tab ${view === "program" ? "active" : ""}`}
            onClick={() => changeView("program")}
          >
            成片
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "object"}
            className={`ave-pane-tab ${view === "object" ? "active" : ""}`}
            onClick={() => changeView("object")}
          >
            对象编辑{" "}
            {p.objectEdits.length > 0 ? `(${p.objectEdits.length})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "qa"}
            className={`ave-pane-tab ${view === "qa" ? "active" : ""}`}
            onClick={() => {
              changeView("qa");
              if (p.latestRenderJob) p.onLoadQa(p.latestRenderJob);
            }}
          >
            QA 与产物
          </button>
        </div>
        <span
          className="ave-monitor-meta"
          hidden={p.mode === "ai"}
          title={p.selectedAsset?.displayName}
        >
          {p.selectedAsset?.displayName ?? "未选择素材"}
          {info?.width ? ` · ${info.width} × ${info.height}` : ""}
        </span>
      </header>
      <div
        className="ave-monitor-view"
        data-monitor="source"
        hidden={view !== "source" && !dual}
        aria-label="源监视器"
        onPointerDown={() => {
          p.onFocusPane("source");
          if (dual) setView("source");
        }}
      >
        {dual && <div className="ave-monitor-label">源素材</div>}
        <div className="ave-monitor-stage">
          {p.snapshot && p.selectedAsset && p.client ? (
            <SourcePreview
              key={`${p.snapshot.projectId}/${p.selectedAsset.assetId}`}
              client={p.client}
              projectId={p.snapshot.projectId}
              revision={p.snapshot.revision}
              asset={p.selectedAsset}
              videoRef={p.sourceVideoRef}
              muted={p.sourceMuted}
              onTimeUpdate={p.onPlayheadChange}
              onDurationChange={p.onDurationChange}
              onPlayStateChange={p.onSourcePlayState}
              onMediaUrlChange={p.onSourceMediaUrlChange}
              onThumbnail={p.onThumbnail}
              seekRequest={
                p.inspectionTime === undefined
                  ? undefined
                  : { sequence: p.sourceRequest, seconds: p.inspectionTime }
              }
            />
          ) : (
            <div className="ave-monitor-empty">
              <Icon name="film" />
              <h1>{p.snapshot ? "导入你的第一段视频" : "从一个项目开始"}</h1>
              <p>
                {p.snapshot
                  ? "选择本地视频，查看画面，再告诉 AVE 你想怎么改。"
                  : "在左侧输入项目名称并创建项目，素材和编辑过程会保存在本机。"}
              </p>
              <button type="button" disabled={!p.snapshot} onClick={p.onImport}>
                <Icon name="plus" />
                导入视频
              </button>
            </div>
          )}
        </div>
        {p.selectedAsset && (
          <div className="ave-transport">
            <div
              className="ave-mini-timeline"
              role="slider"
              tabIndex={0}
              aria-label="源监视器迷你时间轴"
              aria-valuemin={0}
              aria-valuemax={duration}
              aria-valuenow={p.playheadSec}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                  e.preventDefault();
                  p.onStepFrame(e.key === "ArrowRight" ? 1 : -1);
                }
              }}
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                p.onSeek(
                  Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) *
                    duration,
                );
              }}
            >
              <div
                className="ave-mini-range"
                style={{
                  left: `${(Number(p.startSec) / duration) * 100}%`,
                  width: `${Math.min(100, (Number(p.durSec) / duration) * 100)}%`,
                }}
              />
              <div
                className="ave-mini-playhead"
                style={{ left: `${(p.playheadSec / duration) * 100}%` }}
              />
            </div>
            <div className="ave-transport-row">
              <span className="ave-timecode">
                {formatTimecode(p.playheadSec, fps)}{" "}
                <span className="muted">/ {formatTimecode(duration, fps)}</span>
              </span>
              <div className="ave-play-controls">
                <button
                  type="button"
                  className="ghost sm"
                  title="设为入点 · I"
                  onClick={p.onMarkIn}
                >
                  [ 入点
                </button>
                <button
                  type="button"
                  className="ghost icon-button"
                  aria-label="后退一帧"
                  onClick={() => p.onStepFrame(-1)}
                >
                  <Icon name="previous" />
                </button>
                <button
                  type="button"
                  className="ghost icon-button"
                  aria-label={p.sourcePlaying ? "暂停源视频" : "播放源视频"}
                  onClick={p.onTogglePlay}
                >
                  <Icon name={p.sourcePlaying ? "pause" : "play"} />
                </button>
                <button
                  type="button"
                  className="ghost icon-button"
                  aria-label="前进一帧"
                  onClick={() => p.onStepFrame(1)}
                >
                  <Icon name="next" />
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  title="设为出点 · O"
                  onClick={p.onMarkOut}
                >
                  出点 ]
                </button>
              </div>
              <details className="ave-playback-settings">
                <summary aria-label="播放设置">
                  <Icon name="settings" />
                </summary>
                <div className="ave-menu-content">
                  <span className="ave-status-msg">
                    {fps} fps · {p.sourceMuted ? "试听已静音" : "试听开启"}
                  </span>
                  <label>
                    试听音量
                    <input
                      type="range"
                      aria-label="试听音量"
                      min="0"
                      max="1"
                      step="0.05"
                      defaultValue="1"
                      disabled={p.sourceMuted}
                      onChange={(e) => {
                        if (p.sourceVideoRef.current)
                          p.sourceVideoRef.current.volume = Number(
                            e.target.value,
                          );
                      }}
                    />
                  </label>
                  <label>
                    播放速度
                    <select
                      aria-label="播放速度"
                      defaultValue="1"
                      onChange={(e) => {
                        if (p.sourceVideoRef.current)
                          p.sourceVideoRef.current.playbackRate = Number(
                            e.target.value,
                          );
                      }}
                    >
                      <option value="0.25">0.25×</option>
                      <option value="0.5">0.5×</option>
                      <option value="1">1×</option>
                      <option value="1.5">1.5×</option>
                      <option value="2">2×</option>
                      <option value="4">4×</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      const video = p.sourceVideoRef.current;
                      if (!video) return;
                      video.controls = true;
                      const reset = () => {
                        video.controls = Boolean(document.fullscreenElement);
                        if (!document.fullscreenElement)
                          document.removeEventListener(
                            "fullscreenchange",
                            reset,
                          );
                      };
                      document.addEventListener("fullscreenchange", reset);
                      void video.requestFullscreen().catch(() => {
                        video.controls = false;
                        document.removeEventListener("fullscreenchange", reset);
                      });
                    }}
                  >
                    全屏观看
                  </button>
                </div>
              </details>
            </div>
            <div className="ave-range-editor">
              <HotNumberInput
                label="起点"
                ariaLabel="开始秒数"
                value={p.startSec}
                onChange={p.onStartSecChange}
                min={0}
                max={duration}
                step={1 / fps}
              />
              <HotNumberInput
                label="时长"
                ariaLabel="时长秒数"
                value={p.durSec}
                onChange={p.onDurSecChange}
                min={1 / fps}
                max={duration}
                step={1 / fps}
              />
              <button
                type="button"
                className="secondary sm"
                onClick={p.onPlayInToOut}
              >
                试看选区
              </button>
              <button
                type="button"
                disabled={p.submittingTrim}
                onClick={p.onSubmitTrimPlan}
              >
                提交裁剪方案
              </button>
              <details className="ave-edit-options">
                <summary>更多</summary>
                <div className="ave-menu-content">
                  <label>
                    方案说明
                    <input
                      aria-label="裁剪方案说明"
                      value={p.trimIntent}
                      onChange={(e) => p.onTrimIntentChange(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost"
                    onClick={p.onEstimateTimeline}
                  >
                    预估时长
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={p.onAddMarker}
                  >
                    在此添加标记
                  </button>
                  {p.sceneCuts?.cuts.slice(0, 12).map((c) => (
                    <button
                      key={c.frameIndex}
                      type="button"
                      className="ghost"
                      onClick={() => p.onSelectCut(Number(c.ptsTime))}
                    >
                      切点 {secondsToCleanString(Number(c.ptsTime), 2)}s
                    </button>
                  ))}
                </div>
              </details>
            </div>
            {p.trimFeedback.assetId === p.selectedAsset.assetId &&
              p.trimFeedback.message && (
                <p role="status" className="ave-trim-feedback">
                  {p.trimFeedback.message}
                </p>
              )}
            {p.timelineEstimate && (
              <p className="ave-status-msg">
                预计 {p.timelineEstimate.effectiveMainDurationSeconds} 秒 ·{" "}
                {p.timelineEstimate.mainTrackSegments} 段{" "}
                {p.timelineEstimate.warnings?.join(" · ")}
              </p>
            )}
          </div>
        )}
      </div>
      <div
        className="ave-monitor-view"
        data-monitor="program"
        hidden={view !== "program" && !dual}
        aria-label="成片审片"
        onPointerDown={() => {
          p.onFocusPane("program");
          if (dual) setView("program");
        }}
      >
        {dual && <div className="ave-monitor-label">成片</div>}
        <div className="ave-monitor-stage">
          {p.previewRead ? (
            <div className="ave-monitor-empty">
              {p.previewRead.error ? (
                <>
                  <p role="alert">未能打开{p.previewLabel}：{p.previewRead.error}</p>
                  <button type="button" onClick={() => p.onLoadArtifact(p.previewRead!.job)}>
                    重试打开
                  </button>
                </>
              ) : (
                <p role="status" aria-live="polite">正在读取并校验 {p.previewLabel}…</p>
              )}
            </div>
          ) : p.previewUrl ? (
            <div className="ave-program-deck">
              <div className="ave-program-main">
                <div ref={split} className="ave-compare-wrap">
                  <video
                    ref={p.programVideoRef}
                    aria-label="成片预览"
                    src={p.previewUrl}
                    playsInline
                    onTimeUpdate={syncComparison}
                    onSeeked={syncComparison}
                    onRateChange={syncComparison}
                    onPlay={() => {
                      p.onProgramPlayState(true);
                      syncComparison();
                    }}
                    onPause={() => {
                      p.onProgramPlayState(false);
                      syncComparison();
                    }}
                    onEnded={() => {
                      p.onProgramPlayState(false);
                      comparison.current?.pause();
                    }}
                  />
                  {compareMode && canCompare && (
                    <>
                      <div
                        className="ave-compare-overlay"
                        style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                      >
                        <video
                          ref={comparison}
                          aria-label="同步原片对比"
                          src={p.sourceMediaUrl}
                          muted
                          playsInline
                          onLoadedData={syncComparison}
                        />
                      </div>
                      <span className="ave-compare-tag">原片</span>
                      <span className="ave-compare-tag program">成片</span>
                      <div
                        className="ave-compare-divider"
                        role="slider"
                        tabIndex={0}
                        aria-label="原片与成片分屏对比"
                        aria-valuemin={8}
                        aria-valuemax={92}
                        aria-valuenow={splitPct}
                        style={{ left: `${splitPct}%` }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                            e.preventDefault();
                            setSplitPct((v) =>
                              Math.max(
                                8,
                                Math.min(
                                  92,
                                  v + (e.key === "ArrowRight" ? 2 : -2),
                                ),
                              ),
                            );
                          }
                        }}
                        onPointerDown={dragSplit}
                        onPointerMove={(e) => {
                          if (
                            !e.currentTarget.hasPointerCapture(e.pointerId) ||
                            !split.current
                          )
                            return;
                          const box = split.current.getBoundingClientRect();
                          setSplitPct(
                            Math.max(
                              8,
                              Math.min(
                                92,
                                ((e.clientX - box.left) / box.width) * 100,
                              ),
                            ),
                          );
                        }}
                        onPointerUp={(e) => {
                          if (e.currentTarget.hasPointerCapture(e.pointerId))
                            e.currentTarget.releasePointerCapture(e.pointerId);
                        }}
                      />
                    </>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="ave-monitor-empty">
              <Icon name="play" />
              <h2>在这里审查修改结果</h2>
              <p>提交剪辑方案并批准执行后，加载预览，确认画面和声音。</p>
              {playableJob && (
                <button
                  type="button"
                  onClick={() => p.onLoadArtifact(playableJob)}
                >
                  加载可用预览
                </button>
              )}
            </div>
          )}
        </div>
        {p.previewUrl && (
          <PreviewTransport
            videoRef={p.programVideoRef}
            source={p.previewUrl}
            playing={p.programPlaying}
            fps={
              p.previewPlan?.outputRate
                ? Number(p.previewPlan.outputRate.num) /
                  Number(p.previewPlan.outputRate.den)
                : fps
            }
          />
        )}
        <div className="ave-review-toolbar" hidden={Boolean(p.previewRead)}>
          <span className="ave-status-msg">
            {p.previewUrl ? "文件完整性已校验" : "尚未加载成片"}
          </span>
          <button
            type="button"
            className="secondary sm"
            disabled={!p.previewUrl || !p.sourceMediaUrl || !canCompare}
            title={
              canCompare
                ? "按方案源时间同步播放"
                : "单一片段、相同素材且无几何变换的方案才支持同步对比"
            }
            aria-pressed={compareMode}
            onClick={() => setCompareMode((v) => !v)}
          >
            分屏对比
          </button>
          <details>
            <summary>文件与声音检查</summary>
            <p className="ave-status-msg">{p.previewLabel || "尚无产物"}</p>
            <AudioMeter
              qaSummary={p.qaSummary}
              playing={p.programPlaying}
              muted={false}
            />
          </details>
        </div>
      </div>
      {view === "object" && (
        <div className="ave-monitor-view">
          <div className="ave-object-toolbar">
            <div>
              <strong>对象与局部编辑</strong>
              <p>单目标 · 连续九帧 · 需要视觉依赖、权重与兼容硬件</p>
            </div>
            <button
              type="button"
              disabled={!p.selectedAsset}
              onClick={p.onOpenObjectEdit}
            >
              新建去人/对象编辑
            </button>
          </div>
          <div className="ave-object-wrap">
            {p.objectEdits.length ? (
              p.client &&
              p.snapshot &&
              p.objectEdits.map((workflow) => (
                <ObjectEditPanel
                  key={`${p.snapshot!.projectId}:${workflow.workflowId}`}
                  client={p.client!}
                  snapshot={p.snapshot!}
                  workflow={workflow}
                  refresh={p.onRefreshProject}
                  status={p.onStatus}
                />
              ))
            ) : (
              <div className="ave-monitor-empty">
                <h2>先确定要修改的画面范围</h2>
                <p>
                  启动检测后，依次确认人物、掩码与追踪结果。模型配置存在不代表本机已经具备生成能力。
                </p>
                <button
                  type="button"
                  className="secondary"
                  onClick={p.onShowModels}
                >
                  查看模型配置
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {view === "qa" && (
        <div className="ave-object-wrap">
          <div className="ave-object-toolbar">
            <div>
              <strong>质量检查与产物</strong>
              <p>技术校验结果来自处理后台，画面效果仍需人工审片。</p>
            </div>
            <button
              type="button"
              className="secondary sm"
              disabled={!p.latestRenderJob}
              onClick={() => p.latestRenderJob && p.onLoadQa(p.latestRenderJob)}
            >
              刷新 QA & 产物
            </button>
          </div>
          {!p.latestRenderJob && (
            <p className="ave-empty-hint">
              完成一次渲染后，可在这里检查输出时长、音视频参数和文件完整性。
            </p>
          )}
          {p.qaSummary && (
            <section className="ave-qa-summary">
              <h3>QA 门禁摘要</h3>
              <dl className="ave-facts">
                <div>
                  <dt>时长</dt>
                  <dd>{p.qaSummary.durationSeconds ?? "未报告"} 秒</dd>
                </div>
                {p.qaSummary.audioLoudness && (
                  <div>
                    <dt>平均 / 峰值</dt>
                    <dd>
                      {p.qaSummary.audioLoudness.meanVolumeDb} /{" "}
                      {p.qaSummary.audioLoudness.maxVolumeDb} dB
                    </dd>
                  </div>
                )}
                {p.qaSummary.gates.map((g) => (
                  <div key={g.gate}>
                    <dt>{g.gate}</dt>
                    <dd>{g.status === "pass" ? "通过" : g.status}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {p.artifactsResult && (
            <section className="ave-qa-summary">
              <h3>产物清单 ({p.artifactsResult.artifactCount})</h3>
              {p.artifactsResult.artifacts.map((a) => (
                <details key={a.artifactId}>
                  <summary>
                    {a.kind} · {formatBytes(a.sizeBytes)}
                  </summary>
                  <p className="ave-hash">
                    {a.mediaType} · SHA-256 {a.sha256}
                  </p>
                </details>
              ))}
            </section>
          )}
        </div>
      )}
    </section>
  );
}
