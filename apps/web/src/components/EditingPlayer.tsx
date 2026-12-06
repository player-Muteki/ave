import React, { useEffect, useRef, useState } from "react";
import { downloadArtifactBytes, type AveClient } from "@ave/client-sdk";
import type {
  EditingDocument,
  EditingRender,
  JobSnapshot,
} from "@ave/contracts";
import { JOB_LABELS, canPreviewJob } from "../review-model.js";
import { formatError, rationalToSeconds } from "../workbench-state.js";

function usePreviewJob(
  client: AveClient,
  projectId: string,
  binding: EditingRender | undefined,
  jobs: JobSnapshot[],
) {
  const current =
    binding &&
    jobs.find((j) => j.kind === "preview" && j.planId === binding.planId);
  const [archived, setArchived] = useState<JobSnapshot>();
  const olderId = !current && binding?.previewJobId;
  useEffect(() => {
    if (!olderId) return;
    let active = true;
    void client
      .getJob(projectId, olderId)
      .then((job) => {
        if (active && job.kind === "preview" && job.planId === binding?.planId)
          setArchived(job);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, projectId, olderId, binding?.planId]);
  return current || (archived?.jobId === olderId ? archived : undefined);
}
export function EditingPlayer({
  client,
  projectId,
  binding,
  previous,
  jobs,
  label,
  cues,
  video,
  seek,
  onPosition,
  onCancel,
  onRetry,
}: {
  client: AveClient;
  projectId: string;
  binding?: EditingRender;
  previous?: EditingRender;
  jobs: JobSnapshot[];
  label: string;
  cues: EditingDocument["draft"]["subtitleOperations"];
  video: React.RefObject<HTMLVideoElement | null>;
  seek: React.RefObject<number>;
  onPosition: (seconds: number) => void;
  onCancel: (job: JobSnapshot) => void;
  onRetry: () => void;
}) {
  const job = usePreviewJob(client, projectId, binding, jobs);
  const playable =
    job &&
    canPreviewJob(job) &&
    job.artifacts.find((a) => a.kind === "candidate");
  const lastJob = usePreviewJob(client, projectId, previous, jobs);
  const fallback =
    !playable &&
    lastJob &&
    canPreviewJob(lastJob) &&
    lastJob.artifacts.find((a) => a.kind === "candidate");
  const artifact = playable || fallback;
  const lastVideo = useRef<HTMLVideoElement>(null);
  const [oldCues, setOldCues] = useState<
    EditingDocument["draft"]["subtitleOperations"]
  >([]);
  useEffect(() => {
    let active = true;
    setOldCues([]);
    if (fallback && previous)
      void client
        .getEditingVersion({ projectId, version: previous.version })
        .then((v) => {
          if (active) setOldCues(v.document.draft.subtitleOperations);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, projectId, !!fallback, previous?.version]);
  const [loaded, setLoaded] = useState<{ id: string; url: string }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const cache = useRef(new Map<string, string>());
  useEffect(() => {
    setLoaded(undefined);
    return () => {
      for (const url of cache.current.values()) URL.revokeObjectURL(url);
      cache.current.clear();
    };
  }, [client, projectId]);
  useEffect(() => {
    setError("");
    if (!artifact) return;
    const id = artifact.artifactId;
    const cached = cache.current.get(id);
    if (cached) {
      cache.current.delete(id);
      cache.current.set(id, cached);
      setLoaded({ id, url: cached });
      return;
    }
    const controller = new AbortController();
    void downloadArtifactBytes(client, {
      projectId,
      assetId: id,
      revision: artifact.revision,
      signal: controller.signal,
    })
      .then(({ bytes }) => {
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(
          new Blob([bytes.slice().buffer], { type: artifact.blob.mediaType }),
        );
        cache.current.delete(id);
        cache.current.set(id, url);
        while (cache.current.size > 3) {
          const victim = [...cache.current.keys()].find((k) => k !== id && k !== (fallback ? fallback.artifactId : undefined));
          if (!victim) break;
          URL.revokeObjectURL(cache.current.get(victim)!);
          cache.current.delete(victim);
        }
        setLoaded({ id, url });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(formatError(e));
      });
    return () => controller.abort();
  }, [client, projectId, artifact && artifact.artifactId, attempt]);
  const url = artifact && loaded?.id === artifact.artifactId && loaded.url;
  const offset = binding?.range ? rationalToSeconds(binding.range.start) : 0;
  useEffect(() => {
    const el = fallback ? lastVideo.current : video.current;
    if (!el || !url) return;
    const captions = (fallback ? oldCues : cues).filter(
      (cue) => cue.mode === "metadata",
    );
    if (!captions.length) return;
    // Reuse a single caption track to avoid stacking duplicate tracks in the native menu.
    const existing = Array.from(el.textTracks).find((t) => t.label === "工程字幕");
    const track = existing ?? el.addTextTrack("captions", "工程字幕", "zh");
    while (track.cues && track.cues.length > 0) {
      track.removeCue(track.cues[0]!);
    }
    const duration =
      !fallback && binding?.range
        ? rationalToSeconds(binding.range.duration)
        : undefined;
    for (const cue of captions) {
      const start =
        rationalToSeconds(cue.range.start) - (fallback ? 0 : offset);
      const end = Math.min(
        duration ?? Infinity,
        start + rationalToSeconds(cue.range.duration),
      );
      if (end > Math.max(0, start)) {
        const text = cue.text
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        track.addCue(new VTTCue(Math.max(0, start), end, text));
      }
    }
    track.mode = "showing";
    return () => {
      track.mode = "disabled";
    };
  }, [
    url,
    offset,
    binding?.range?.duration.num,
    binding?.range?.duration.den,
    JSON.stringify(fallback ? oldCues : cues),
  ]);
  const waiting =
    error ||
    (job
      ? (JOB_LABELS[job.state] ?? job.state)
      : binding
        ? "已提交预览，等候后台"
        : "此版本尚无对应预览");
  return (
    <div className="ave-edit-player">
      <div className="ave-edit-player-title">
        {fallback && previous
          ? "上次可播放预览 · 工程 v" + previous.version
          : label + " · " + (binding?.range ? "选区预览" : "整片预览")}
      </div>
      {url && (
        <video
          key={url}
          aria-label={fallback ? "历史工程预览" : label + "视频"}
          ref={fallback ? lastVideo : video}
          src={url}
          controls
          playsInline
          onLoadedMetadata={(e) => {
            if (!fallback) {
              const dur = Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : Infinity;
              e.currentTarget.currentTime = Math.max(
                0,
                Math.min(dur, seek.current - offset),
              );
            }
          }}
          onTimeUpdate={(e) => {
            if (!fallback) onPosition(e.currentTarget.currentTime + offset);
          }}
        />
      )}
      {(!url || fallback) && (
        <div
          className={url ? "ave-edit-row" : "ave-edit-player-empty"}
          role="status"
        >
          {label} · {waiting}
          {job?.phaseDetail && <small>{job.phaseDetail}</small>}
          {job?.error && <small>{job.error.sanitizedDetail}</small>}
          {error ? (
            <button onClick={() => setAttempt((n) => n + 1)}>重读预览</button>
          ) : job &&
            !["completed", "failed", "cancelled", "awaiting_review"].includes(
              job.state,
            ) ? (
            <button onClick={() => onCancel(job)}>取消预览</button>
          ) : (
            <button onClick={onRetry}>
              {binding ? "重试预览" : "生成预览"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
