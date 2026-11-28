import React, { useEffect, useState } from "react";
import { AveClient, downloadArtifactBytes, MAX_DESK_SOURCE_BYTES } from "@ave/client-sdk";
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
}: Props) {
  const large = BigInt(asset.original.bytes) > BigInt(MAX_DESK_SOURCE_BYTES);
  const [proxy, setProxy] = useState(
    () =>
      Boolean(asset.proxy) &&
      (large || !document.createElement("video").canPlayType(asset.original.mediaType)),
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
      const video = new Blob([result.bytes.slice().buffer], { type: blob.mediaType });
      const url = URL.createObjectURL(video);
      setMedia({ hash: result.sha256, url });
      onMediaUrlChange?.(url);
    })().catch((reason) => {
      if (!controller.signal.aborted) setError(formatError(reason));
    });
    return () => controller.abort();
  }, [client, projectId, id, revision, blob.sha256, blob.mediaType, deferred, media?.hash, onMediaUrlChange]);

  useEffect(
    () => () => {
      if (media) {
        URL.revokeObjectURL(media.url);
        onMediaUrlChange?.("");
      }
    },
    [media, onMediaUrlChange],
  );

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
    <figure style={{ margin: 0, width: "100%", display: "flex", flexDirection: "column", gap: 5 }}>
      <video
        ref={videoRef}
        aria-label="素材预览"
        src={media.url}
        controls
        playsInline
        muted={muted}
        preload="auto"
        style={{ display: "block", width: "100%", maxHeight: 256, background: "#000", borderRadius: 3 }}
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
          if (!proxy && asset.proxy && asset.proxy.sha256 !== blob.sha256) setProxy(true);
          else setError("播放器不支持此视频编码。");
        }}
      />
      <figcaption className="ave-status-msg" style={{ fontSize: 10.5, textAlign: "center" }}>
        {asset.displayName}
        {proxy && " · 无声代理预览"}
      </figcaption>
    </figure>
  );
}
