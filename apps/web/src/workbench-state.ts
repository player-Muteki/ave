import type {
  AssetMetadata,
  EditPlanDraftV1,
  ProjectSnapshot,
  Rational,
  SourceAsset,
  TimeRange,
} from "@ave/contracts";

function parseSeconds(value: string): Rational {
  const text = value.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    throw new Error("请输入非负秒数，可以使用小数。");
  }
  const [whole, decimals = ""] = text.split(".");
  const fraction = decimals.replace(/0+$/, "");
  return {
    num: BigInt((whole || "0") + fraction).toString(),
    den: (10n ** BigInt(fraction.length)).toString(),
  };
}

export function readTrimRange(startSeconds: string, durationSeconds: string): TimeRange {
  const start = parseSeconds(startSeconds);
  const duration = parseSeconds(durationSeconds);
  if (duration.num === "0") throw new Error("裁剪时长必须大于零。");
  return { start, duration };
}

export function rationalToSeconds(value: Rational): number {
  const den = Number(value.den);
  if (!Number.isFinite(den) || den <= 0) return 0;
  const num = Number(value.num);
  return Number.isFinite(num) ? num / den : 0;
}

export function secondsToCleanString(seconds: number, maxDecimals = 3): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0";
  const rounded = Number(seconds.toFixed(maxDecimals));
  return String(rounded);
}

export function formatTimecode(seconds: number, fps = 25): string {
  const safeFps = Number.isFinite(fps) && fps > 0 ? Math.round(fps) : 25;
  const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalFrames = Math.floor(clamped * safeFps + 1e-6);
  const frames = totalFrames % safeFps;
  const totalSec = Math.floor(totalFrames / safeFps);
  const secs = totalSec % 60;
  const mins = Math.floor(totalSec / 60) % 60;
  const hours = Math.floor(totalSec / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

export function formatBytes(bytes: string | number): string {
  const n = typeof bytes === "string" ? Number(bytes) : bytes;
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function clampTrimWindow(
  startSec: number,
  durSec: number,
  totalDurationSec: number,
  minDurationSec = 0.04,
): { start: number; duration: number } {
  const safeTotal = Number.isFinite(totalDurationSec) && totalDurationSec > 0 ? totalDurationSec : Math.max(startSec + durSec, 1);
  const minDur = Math.min(minDurationSec, safeTotal);
  const start = Math.max(0, Math.min(Number.isFinite(startSec) ? startSec : 0, Math.max(0, safeTotal - minDur)));
  const maxDur = Math.max(minDur, safeTotal - start);
  const duration = Math.max(minDur, Math.min(Number.isFinite(durSec) ? durSec : minDur, maxDur));
  return {
    start: Number(start.toFixed(3)),
    duration: Number(duration.toFixed(3)),
  };
}

export type ComposerCommand =
  | { kind: "trim"; start: string; duration: string; intent: string }
  | { kind: "object" }
  | { kind: "cuts" }
  | { kind: "waveform" }
  | { kind: "approve" }
  | { kind: "help" }
  | { kind: "prompt"; text: string };

export function parseComposerCommand(raw: string): ComposerCommand {
  const text = raw.trim();
  if (!text.startsWith("/")) {
    return { kind: "prompt", text };
  }
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  if (cmd === "/trim") {
    const start = rest[0] ?? "0";
    const duration = rest[1] ?? "2";
    const intent = rest.slice(2).join(" ").trim() || `保留 ${start}s 起 ${duration}s 片段`;
    return { kind: "trim", start, duration, intent };
  }
  if (cmd === "/object" || cmd === "/remove") return { kind: "object" };
  if (cmd === "/cuts" || cmd === "/scenes") return { kind: "cuts" };
  if (cmd === "/waveform" || cmd === "/audio") return { kind: "waveform" };
  if (cmd === "/approve") return { kind: "approve" };
  if (cmd === "/help") return { kind: "help" };
  return { kind: "prompt", text };
}

export interface AssetSummaryInfo {
  width?: number;
  height?: number;
  fps: number;
  videoCodec?: string;
  audioCodec?: string;
  durationSec: number | null;
  frameCount: number | null;
}

export function describeAssetMeta(asset: SourceAsset, metadata?: AssetMetadata | null): AssetSummaryInfo {
  const streams = metadata?.streams?.length ? metadata.streams : asset.streams;
  const video = streams.find((s) => s.kind === "video");
  const audio = streams.find((s) => s.kind === "audio");
  let fps = 25;
  if (video?.averageRate) {
    const parsed = rationalToSeconds(video.averageRate);
    if (parsed > 0 && parsed <= 240) fps = parsed;
  } else if (video?.timeBase) {
    const tb = rationalToSeconds(video.timeBase);
    if (tb > 0 && 1 / tb <= 240) fps = 1 / tb;
  }
  const durationSec = metadata?.durationSeconds ? Number(metadata.durationSeconds) : null;
  return {
    width: video?.width,
    height: video?.height,
    fps: Number(fps.toFixed(3)),
    videoCodec: video?.codec,
    audioCodec: audio?.codec,
    durationSec: durationSec !== null && Number.isFinite(durationSec) ? durationSec : null,
    frameCount: metadata?.frameCount ?? null,
  };
}

export function buildSingleTrimDraft(
  project: ProjectSnapshot,
  asset: SourceAsset,
  range: TimeRange,
  intent: string,
): EditPlanDraftV1 {
  const video = asset.streams.find((s) => s.kind === "video");
  if (!video) {
    throw new Error("所选素材不包含视频流。");
  }
  const { start, duration } = range;
  if (!/^(0|[1-9][0-9]*)$/.test(start.num) || !/^[1-9][0-9]*$/.test(start.den)) {
    throw new Error("起始时间必须是非负有理数。");
  }
  if (!/^[1-9][0-9]*$/.test(duration.num) || !/^[1-9][0-9]*$/.test(duration.den)) {
    throw new Error("裁剪时长必须是正有理数。");
  }
  return {
    schemaVersion: "video.edit-plan/v1",
    projectId: project.projectId,
    baseTimelineRevision: project.revision,
    baseAssetManifestHash: project.baseAssetManifestHash,
    preferredDeterministicBackendId: "ffmpeg",
    intent: intent.trim() || "桌面端裁剪片段",
    trimOperations: [
      {
        opId: "trim-main-1",
        order: "1",
        trackId: "v1",
        clipId: "clip-main-1",
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        },
        sourceRange: { start, duration },
        recordRange: { start: { num: "0", den: "1" }, duration },
      },
    ],
    transformOperations: [],
    audioOperations: [],
    transitionOperations: [],
    subtitleOperations: [],
    generationRequests: [],
    qaRequirements: [],
    externalDestinations: [],
    maxCostMicros: "0",
  };
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
