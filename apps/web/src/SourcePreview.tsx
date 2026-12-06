import React, { useEffect, useState } from "react";
import {
  AveClient,
  downloadArtifactBytes,
  MAX_DESK_SOURCE_BYTES,
} from "@ave/client-sdk";
import type { SourceAsset } from "@ave/contracts";
import { formatError } from "./workbench-state.js";

interface Props {
  client: AveClient;
  projectId: string;
  revision: string;
  asset: SourceAsset;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  muted?: boolean;
  onTimeUpdate?: (currentTime: number) => void;
  onDurationChange?: (duration: number) => void;
  onPlayStateChange?: (playing: boolean) => void;
  seekRequest?: { sequence: number; seconds: number };
  onThumbnail?: (assetId: string, url: string) => void;
  onMediaUrlChange?: (url: string) => void;
}

export function SourcePreview({
  client,
  projectId,
  revision,
  asset,
  videoRef,
  muted,
  onTimeUpdate,
  onDurationChange,
  onPlayStateChange,
  onMediaUrlChange,
  onThumbnail,
  seekRequest,
}: Props) {
  const large = BigInt(asset.original.bytes) > BigInt(MAX_DESK_SOURCE_BYTES);
  const [proxy, setProxy] = useState(
    () =>
      Boolean(asset.proxy) &&
      (large ||
        !document.createElement("video").canPlayType(asset.original.mediaType)),
  );
  const [loadOriginal, setLoadOriginal] = useState(false);
  const [media, setMedia] = useState<{ hash: string; url: string }>();
  const [error, setError] = useState("");
  const blob = proxy && asset.proxy ? asset.proxy : asset.original;
  const id = proxy ? asset.assetId + ".proxy" : asset.assetId;
  const deferred = large && !proxy && !loadOriginal;

  useEffect(() => {
    if (deferred || media?.hash === blob.sha256) return;
    const controller = new AbortController();
    setError("");
    void (async () => {
      const result = await downloadArtifactBytes(client, {
        projectId,
        assetId: id,
        revision,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.sha256 !== blob.sha256) throw new Error("素材预览校验失败。");
      const video = new Blob([result.bytes.slice().buffer], {
        type: blob.mediaType,
      });
      const url = URL.createObjectURL(video);
      setMedia({ hash: result.sha256, url });
    })().catch((reason) => {
      if (!controller.signal.aborted) setError(formatError(reason));
    });
    return () => controller.abort();
  }, [
    client,
    projectId,
    id,
    revision,
    blob.sha256,
    blob.mediaType,
    deferred,
    media?.hash,
    onMediaUrlChange,
  ]);

  useEffect(() => {
    onMediaUrlChange?.(media?.url ?? "");
  }, [media?.url, onMediaUrlChange]);

  useEffect(
    () => () => {
      if (media) {
        URL.revokeObjectURL(media.url);
      }
    },
    [media],
  );

  useEffect(
    () => () => {
      onMediaUrlChange?.("");
    },
    [onMediaUrlChange],
  );

  useEffect(() => {
    const video = videoRef?.current;
    if (!video || !seekRequest || !media) return;
    const seek = () => {
      if (!Number.isFinite(seekRequest.seconds)) return;
      video.currentTime = Math.max(
        0,
        Math.min(video.duration || seekRequest.seconds, seekRequest.seconds),
      );
    };
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
    return () => video.removeEventListener("loadedmetadata", seek);
  }, [seekRequest?.sequence, media?.hash, videoRef]);

  if (deferred) {
    return (
      <button type="button" onClick={() => setLoadOriginal(true)}>
        加载原片预览
      </button>
    );
  }
  if (error) {
    return (
      <p role="alert" className="ave-error-msg">
        素材预览失败 · {error}
      </p>
    );
  }
  if (!media || media.hash !== blob.sha256) {
    return (
      <p role="status" className="ave-status-msg">
        正在加载素材预览…
      </p>
    );
  }
  return (
    <figure className="ave-source-figure">
      <video
        ref={videoRef}
        aria-label="素材预览"
        src={media.url}
        playsInline
        muted={muted}
        preload="auto"
        className="ave-source-video"
        onLoadedData={(event) => {
          const video = event.currentTarget;
          if (!onThumbnail || !video.videoWidth) return;
          try {
            const canvas = document.createElement("canvas");
            canvas.width = 240;
            canvas.height = Math.max(
              1,
              Math.round((240 * video.videoHeight) / video.videoWidth),
            );
            canvas
              .getContext("2d")
              ?.drawImage(video, 0, 0, canvas.width, canvas.height);
            onThumbnail(asset.assetId, canvas.toDataURL("image/jpeg", 0.75));
          } catch {
            /* Thumbnail failure never blocks playback. */
          }
        }}
        onPlay={() => onPlayStateChange?.(true)}
        onPause={() => onPlayStateChange?.(false)}
        onEnded={() => onPlayStateChange?.(false)}
        onTimeUpdate={(e) => onTimeUpdate?.(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) {
            onDurationChange?.(e.currentTarget.duration);
          }
        }}
        onError={() => {
          if (!proxy && asset.proxy && asset.proxy.sha256 !== blob.sha256)
            setProxy(true);
          else setError("播放器不支持此视频编码。");
        }}
      />
      <figcaption className="ave-source-caption">
        {asset.displayName}
        {proxy && " · 无声代理预览"}
      </figcaption>
    </figure>
  );
}
