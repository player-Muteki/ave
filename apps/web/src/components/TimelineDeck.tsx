import React, { useMemo, useRef, useState } from "react";
import type {
  AssetMetadata,
  ObjectEditWorkflow,
  SceneCuts,
  SourceAsset,
  WaveformSummary,
} from "@ave/contracts";
import {
  clampTrimWindow,
  describeAssetMeta,
  formatTimecode,
  rationalToSeconds,
  secondsToCleanString,
} from "../workbench-state.js";

interface TimelineDeckProps {
  selectedAsset: SourceAsset | undefined;
  selectedMetadata: AssetMetadata | null;
  mediaDurationSec: number;
  playheadSec: number;
  onSeek: (sec: number) => void;
  startSec: string;
  durSec: string;
  onTrimRangeChange: (startStr: string, durStr: string) => void;
  sceneCuts: SceneCuts | null;
  waveform: WaveformSummary | null;
  objectEdits: ObjectEditWorkflow[];
  onSelectObjectTrack: () => void;
  onAnalyzeWaveform: () => void;
  onAnalyzeCuts: () => void;
  analyzingMedia: boolean;
}

export function TimelineDeck({
  selectedAsset,
  selectedMetadata,
  mediaDurationSec,
  playheadSec,
  onSeek,
  startSec,
  durSec,
  onTrimRangeChange,
  sceneCuts,
  waveform,
  objectEdits,
  onSelectObjectTrack,
  onAnalyzeWaveform,
  onAnalyzeCuts,
  analyzingMedia,
}: TimelineDeckProps) {
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);

  const info = selectedAsset ? describeAssetMeta(selectedAsset, selectedMetadata) : null;
  const parsedStart = Math.max(0, Number.parseFloat(startSec) || 0);
  const parsedDur = Math.max(0.04, Number.parseFloat(durSec) || 2);
  const totalSec = Math.max(
    info?.durationSec ?? 0,
    mediaDurationSec,
    parsedStart + parsedDur,
    4,
  );
  const fps = info?.fps ?? 25;

  const pct = (sec: number) => `${Math.max(0, Math.min(100, (sec / totalSec) * 100))}%`;

  const ticks = useMemo(() => {
    const count = Math.max(4, Math.min(16, Math.round(8 * zoom)));
    const list: Array<{ sec: number; left: string }> = [];
    for (let i = 0; i <= count; i++) {
      const sec = (totalSec * i) / count;
      list.push({ sec, left: `${(i / count) * 100}%` });
    }
    return list;
  }, [totalSec, zoom]);

  const clientXToSeconds = (clientX: number): number => {
    const el = trackAreaRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * totalSec;
  };

  const startHandleDrag = (edge: "in" | "out", event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const origStart = parsedStart;
    const origEnd = parsedStart + parsedDur;
    const onMove = (moveEvent: PointerEvent) => {
      const sec = clientXToSeconds(moveEvent.clientX);
      if (edge === "in") {
        const nextStart = Math.max(0, Math.min(sec, origEnd - 0.04));
        const clamped = clampTrimWindow(nextStart, origEnd - nextStart, totalSec);
        onTrimRangeChange(secondsToCleanString(clamped.start), secondsToCleanString(clamped.duration));
      } else {
        const nextEnd = Math.max(origStart + 0.04, Math.min(sec, totalSec));
        const clamped = clampTrimWindow(origStart, nextEnd - origStart, totalSec);
        onTrimRangeChange(secondsToCleanString(clamped.start), secondsToCleanString(clamped.duration));
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const waveformBars = useMemo(() => {
    if (waveform && waveform.buckets.length > 0) {
      const values = waveform.buckets.map((b) => Math.max(0.06, Math.min(1, Number(b) || 0.08)));
      const maxVal = Math.max(...values, 0.1);
      return values.map((v) => v / maxVal);
    }
    return [];
  }, [waveform]);

  return (
    <section className="ave-timeline" aria-label="多轨非线性时间线">
      <div className="ave-timeline-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontWeight: 600, fontSize: 11.5 }}>时间线 Timeline</span>
          <span className="ave-timecode">{formatTimecode(playheadSec, fps)}</span>
          {selectedAsset && (
            <span className="ave-badge accent">
              入 {secondsToCleanString(parsedStart, 2)}s → 出{" "}
              {secondsToCleanString(parsedStart + parsedDur, 2)}s ({secondsToCleanString(parsedDur, 2)}s)
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="secondary sm"
            disabled={!selectedAsset || analyzingMedia}
            onClick={onAnalyzeCuts}
          >
            切点标记
          </button>
          <button
            type="button"
            className="secondary sm"
            disabled={!selectedAsset || analyzingMedia}
            onClick={onAnalyzeWaveform}
          >
            音频波形
          </button>
          <div className="ave-segmented" aria-label="时间线缩放">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
              title="缩小时间线"
            >
              −
            </button>
            <button type="button" onClick={() => setZoom(1)} title="适配视图">
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(4, Number((z + 0.5).toFixed(1))))}
              title="放大时间线"
            >
              +
            </button>
          </div>
        </div>
      </div>

      <div className="ave-timeline-grid">
        <div className="ave-track-headers">
          <div className="ave-ruler-corner">{fps} FPS</div>
          <div className="ave-track-head">
            <span className="ave-track-tag">V1</span>
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>主视频</span>
          </div>
          <div className="ave-track-head">
            <span className="ave-track-tag audio">A1</span>
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>音频波形</span>
          </div>
          <div className="ave-track-head">
            <span className="ave-track-tag fx">FX</span>
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>对象掩码</span>
          </div>
        </div>

        <div className="ave-tracks-canvas">
          <div
            ref={trackAreaRef}
            style={{
              position: "relative",
              width: `${Math.round(zoom * 100)}%`,
              minWidth: "100%",
              flex: 1,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {/* Playhead indicator */}
            <div className="ave-playhead" style={{ left: pct(playheadSec) }} aria-hidden="true" />

            {/* Timecode ruler */}
            <div
              className="ave-ruler"
              role="slider"
              aria-label="时间线播放头"
              aria-valuemin={0}
              aria-valuemax={Number(totalSec.toFixed(2))}
              aria-valuenow={Number(playheadSec.toFixed(2))}
              tabIndex={0}
              onClick={(e) => onSeek(clientXToSeconds(e.clientX))}
            >
              {ticks.map((t, idx) => (
                <div key={idx} className="ave-ruler-tick" style={{ left: t.left }}>
                  {secondsToCleanString(t.sec, 1)}s
                </div>
              ))}
              {sceneCuts?.cuts.map((c) => {
                const sec = Number(c.ptsTime);
                return (
                  <div
                    key={`${c.frameIndex}-${c.ptsTime}`}
                    className="ave-cut-marker"
                    style={{ left: pct(sec) }}
                    title={`场景切点 @ ${c.ptsTime}s (帧 ${c.frameIndex})`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSeek(sec);
                    }}
                  />
                );
              })}
            </div>

            {/* V1 Video Track */}
            <div className="ave-track-lane">
              {selectedAsset ? (
                <>
                  <div className="ave-clip-bar" title={`${selectedAsset.displayName} · ${secondsToCleanString(totalSec, 2)}s`} />
                  <div
                    className="ave-trim-window"
                    style={{
                      left: pct(parsedStart),
                      width: `${Math.max(1.5, Math.min(100, (parsedDur / totalSec) * 100))}%`,
                    }}
                    title="拖动左右边缘调整裁剪入出点"
                  >
                    <div
                      className="ave-trim-handle left"
                      role="separator"
                      aria-label="拖动调整入点"
                      onPointerDown={(e) => startHandleDrag("in", e)}
                    />
                    <div className="ave-clip-label">
                      {selectedAsset.displayName} · {secondsToCleanString(parsedDur, 2)}s
                    </div>
                    <div
                      className="ave-trim-handle right"
                      role="separator"
                      aria-label="拖动调整出点"
                      onPointerDown={(e) => startHandleDrag("out", e)}
                    />
                  </div>
                </>
              ) : (
                <span className="ave-status-msg" style={{ paddingLeft: 12 }}>
                  导入并选择素材后，V1 轨道将展示素材片段与可拖拽裁剪区间。
                </span>
              )}
            </div>

            {/* A1 Audio Waveform Track */}
            <div className="ave-track-lane">
              {selectedAsset ? (
                waveformBars.length > 0 ? (
                  <svg
                    className="ave-waveform-svg"
                    viewBox={`0 0 ${waveformBars.length * 4} 36`}
                    preserveAspectRatio="none"
                    aria-label="音频波形图"
                  >
                    {waveformBars.map((amp, i) => {
                      const h = Math.max(3, amp * 30);
                      const y = (36 - h) / 2;
                      return (
                        <rect
                          key={i}
                          x={i * 4 + 0.5}
                          y={y}
                          width={2.5}
                          height={h}
                          rx={1}
                          fill="#10b981"
                          fillOpacity={0.75}
                        />
                      );
                    })}
                  </svg>
                ) : (
                  <div
                    style={{
                      width: "100%",
                      height: 32,
                      margin: "0 4px",
                      borderRadius: 4,
                      background: "rgba(16, 185, 129, 0.08)",
                      border: "1px dashed rgba(16, 185, 129, 0.28)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "0 10px",
                    }}
                  >
                    <span className="ave-status-msg">
                      {info?.audioCodec ? `音轨 (${info.audioCodec}) · 尚未提取真实波形` : "当前素材无音轨或未分析"}
                    </span>
                    <button
                      type="button"
                      className="secondary sm"
                      disabled={analyzingMedia}
                      onClick={onAnalyzeWaveform}
                    >
                      提取波形
                    </button>
                  </div>
                )
              ) : (
                <span className="ave-status-msg" style={{ paddingLeft: 12 }}>
                  A1 音频轨
                </span>
              )}
            </div>

            {/* FX / Object Edit Track */}
            <div className="ave-track-lane">
              {objectEdits.length > 0 ? (
                objectEdits.map((wf) => {
                  const s = rationalToSeconds(wf.sourceRange.start);
                  const d = rationalToSeconds(wf.sourceRange.duration);
                  return (
                    <div
                      key={wf.workflowId}
                      className="ave-fx-span"
                      style={{
                        left: pct(s),
                        width: `${Math.max(8, Math.min(100, (d / totalSec) * 100))}%`,
                      }}
                      onClick={onSelectObjectTrack}
                      title={`对象编辑 · ${wf.state}`}
                    >
                      <span>对象编辑</span>
                      <span className="ave-badge violet">{wf.state}</span>
                    </div>
                  );
                })
              ) : (
                <span className="ave-status-msg" style={{ paddingLeft: 12 }}>
                  FX 对象轨 · 开启去人/对象编辑后将显示处理区间与掩码状态
                </span>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
