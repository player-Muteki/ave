import React, { useEffect, useState } from "react";
import { formatTimecode } from "../workbench-state.js";
import { Icon } from "./Icon.js";

/** The same token-driven transport in both workspaces, without browser-specific chrome. */
export function PreviewTransport({
  videoRef,
  source,
  playing,
  fps,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  source: string;
  playing: boolean;
  fps: number;
}) {
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const update = () => {
      setTime(video.currentTime);
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    };
    const fullscreen = () => {
      video.controls = document.fullscreenElement === video;
    };
    update();
    video.addEventListener("timeupdate", update);
    video.addEventListener("loadedmetadata", update);
    video.addEventListener("emptied", update);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      video.removeEventListener("timeupdate", update);
      video.removeEventListener("loadedmetadata", update);
      video.removeEventListener("emptied", update);
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, [videoRef, source]);
  const seek = (seconds: number) => {
    if (videoRef.current)
      videoRef.current.currentTime = Math.max(0, Math.min(duration, seconds));
  };
  return (
    <div className="ave-transport" aria-label="成片播放控制">
      <input
        type="range"
        className="ave-preview-seek"
        aria-label="成片播放位置"
        min={0}
        max={duration || 1}
        step={1 / fps}
        value={time}
        onChange={(event) => seek(Number(event.target.value))}
        onKeyDown={(event) => event.stopPropagation()}
      />
      <div className="ave-transport-row">
        <span className="ave-timecode">
          {formatTimecode(time, fps)}{" "}
          <span className="muted">/ {formatTimecode(duration, fps)}</span>
        </span>
        <div className="ave-play-controls">
          <button
            type="button"
            className="ghost icon-button"
            aria-label="成片后退一帧"
            onClick={() => seek(time - 1 / fps)}
          >
            <Icon name="previous" />
          </button>
          <button
            type="button"
            className="ghost icon-button"
            aria-label={playing ? "暂停成片" : "播放成片"}
            onClick={() => {
              const video = videoRef.current;
              if (!video) return;
              if (video.paused)
                void video
                  .play()
                  .catch(() => setError("播放未能开始，请重试。"));
              else video.pause();
            }}
          >
            <Icon name={playing ? "pause" : "play"} />
          </button>
          <button
            type="button"
            className="ghost icon-button"
            aria-label="成片前进一帧"
            onClick={() => seek(time + 1 / fps)}
          >
            <Icon name="next" />
          </button>
        </div>
        <details className="ave-playback-settings">
          <summary aria-label="成片播放设置">
            <Icon name="settings" />
          </summary>
          <div className="ave-menu-content">
            <label>
              成片试听音量
              <input
                type="range"
                aria-label="成片试听音量"
                min={0}
                max={1}
                step={0.05}
                defaultValue={1}
                onChange={(event) => {
                  if (videoRef.current)
                    videoRef.current.volume = Number(event.target.value);
                }}
              />
            </label>
            <label>
              成片播放速度
              <select
                aria-label="成片播放速度"
                defaultValue="1"
                onChange={(event) => {
                  if (videoRef.current)
                    videoRef.current.playbackRate = Number(event.target.value);
                }}
              >
                {[0.25, 0.5, 1, 1.5, 2, 4].map((rate) => (
                  <option key={rate} value={rate}>
                    {rate}×
                  </option>
                ))}
              </select>
            </label>
            <p className="ave-status-msg">音量仅影响试听，不改变输出音轨。</p>
          </div>
        </details>
        <button
          type="button"
          className="ghost icon-button"
          aria-label="成片全屏"
          onClick={() => {
            void videoRef.current
              ?.requestFullscreen()
              .catch(() => setError("当前窗口无法进入全屏。"));
          }}
        >
          <Icon name="expand" />
        </button>
      </div>
      {error && (
        <p className="ave-error-msg" role="status">
          {error}
        </p>
      )}
    </div>
  );
}
