import { editorFailure, type AcceptedEditPlan, type Rational, type SourceAsset, type StreamDescriptor } from "@ave/contracts";
import { deliveredCues, segmentGeometry } from "./ffmpeg-graph.js";
import { rationalAdd, rationalCompare, rationalSub } from "@ave/domain";
import { parseRational } from "./ffmpeg-parse.js";

export interface ProbeDocument {
  format: { duration?: string; start_time?: string; format_name?: string };
  streams: Array<{
    index: number;
    codec_type: string;
    codec_name?: string;
    profile?: string;
    time_base?: string;
    duration_ts?: number;
    start_pts?: number;
    avg_frame_rate?: string;
    width?: number;
    height?: number;
    sample_rate?: string;
    channels?: number;
    channel_layout?: string;
    color_space?: string;
    color_transfer?: string;
    color_primaries?: string;
    sample_aspect_ratio?: string;
    disposition?: Record<string, number>;
    tags?: Record<string, string>;
    side_data_list?: Array<{ side_data_type?: string; rotation?: number | string }>;
  }>;
  chapters?: unknown[];
}

export interface SceneCutDocument {
  schemaVersion: "video.scene-cuts/v1";
  reportId: string;
  assetId: string;
  sourceSha256: string;
  indexSha256: string;
  ffmpegBuildHash: string;
  streamUid: string;
  rate: Rational | null;
  threshold: string;
  minGapSeconds: string;
  frameCount: number;
  truncated: boolean;
  cuts: Array<{ frameIndex: number; ptsTime: string; score: string; aligned: Rational }>;
  stats: { maxScore: string; meanScore: string };
}

export interface WaveformDocument {
  schemaVersion: "video.waveform/v1";
  reportId: string;
  assetId: string;
  sourceSha256: string;
  indexSha256: string;
  streamUid: string;
  sampleRate: number;
  bucketMs: number;
  durationAnalyzedMs: string;
  truncated: boolean;
  buckets: string[];
}


export function assertCandidateAudio(
  source: ReadonlyArray<Pick<StreamDescriptor, "kind" | "channels">>,
  output: ReadonlyArray<
    Pick<
      ProbeDocument["streams"][number],
      "codec_type" | "codec_name" | "sample_rate" | "channels"
    >
  >,
  foldChannels?: number,
): void {
  const expected = source.filter((stream) => stream.kind === "audio");
  const actual = output.filter((stream) => stream.codec_type === "audio");
  if (
    actual.length !== expected.length ||
    actual.some((stream, index) => {
      // An authored fold (FilmCraft's `AudioSettings.channels`) decides the count;
      // the source profile only says what the mix came from.
      const channels = foldChannels ?? expected[index]?.channels;
      return (
        stream.codec_name !== "aac" ||
        stream.sample_rate !== "48000" ||
        !stream.channels ||
        (channels !== undefined && stream.channels !== channels)
      );
    })
  ) {
    editorFailure("QA_FAILED", "Candidate audio tracks differ from the approved render profile");
  }
}

/**
 * How many channels an authored fold asks the delivered file for — FilmCraft's
 * `AudioSettings.channels`, whose export path folds the sequence mix to it. Only a
 * final render carries the fold (the preview is the mix being approved), so a
 * preview answers `undefined` and is checked against the source profile instead.
 */
export function channelsOf(
  authored: AcceptedEditPlan["outputAudioChannels"],
  kind: "preview" | "final",
): number | undefined {
  if (kind !== "final" || !authored) return undefined;
  return authored === "mono" ? 1 : 2;
}

/** What the measure-then-gain delivery pass measured and did (FilmCraft's `LoudnessReport`). */
export interface LoudnessReport {
  targetLufs: number;
  measuredLufs: number | null;
  gainDb: number;
  achievedLufs: number | null;
  cappedByPeak: boolean;
}



export function checkCandidate(
  doc: ProbeDocument,
  asset: SourceAsset,
  plan: AcceptedEditPlan,
  kind: "preview" | "final",
  audioProfile: StreamDescriptor | undefined,
  audioOnly = false,
  // The review proxy is a picture/sound proxy by design (it maps `0:v:0` and
  // `0:a:0?`), so it never carries the delivery's caption track; the candidate
  // itself was already checked with the track expected.
  expectSubtitles = true,
  /** Channels an authored fold asks the sound for; absent compares to the source. */
  foldChannels?: number,
): void {
  const video = doc.streams.find((s) => s.codec_type === "video");
  const source = asset.streams.find((s) => s.kind === "video");
  const candidateTransforms = new Map(plan.transformOperations.map((t) => [t.clipId, t]));
  const v1First = plan.trimOperations.find((op) => op.trackId === "v1") ?? plan.trimOperations[0]!;
  const outGeo = segmentGeometry(source ?? {}, candidateTransforms.get(v1First.clipId));
  const width = kind === "final" ? plan.outputFrame?.width ?? (outGeo.width || source?.width) : 640;
  const height = kind === "final" ? plan.outputFrame?.height ?? (outGeo.height || source?.height) : 360;
  // A sound-only delivery writes no subtitle stream at all, even when the plan
  // carries cues: they leave as a caption sidecar file instead.
  const metaSubs =
    !audioOnly && expectSubtitles && deliveredCues(plan).some((op) => op.mode === "metadata")
      ? 1
      : 0;
  if (audioOnly) {
    // FilmCraft's audio-only formats carry exactly one stream: the sound. A picture
    // that showed up here would mean the render wrote the wrong file.
    const only = doc.streams.length === 1 ? doc.streams[0] : undefined;
    if (!only || only.codec_type !== "audio" || only.codec_name !== "aac") {
      editorFailure("QA_FAILED", "An audio-only candidate must carry one AAC audio stream");
    }
    if (!audioProfile) editorFailure("QA_FAILED", "An audio-only candidate needs an audio profile");
  }
  const expectedStreams = 1 + (audioProfile ? 1 : 0) + metaSubs;
  if (
    !audioOnly &&
    (!video ||
      video.codec_name !== "h264" ||
      video.width !== width ||
      video.height !== height ||
      doc.streams.length !== expectedStreams)
  ) {
    editorFailure("QA_FAILED", "Unexpected candidate streams or dimensions");
  }
  if (metaSubs && !doc.streams.some((s) => s.codec_type === "subtitle" && s.codec_name === "mov_text")) {
    editorFailure("QA_FAILED", "Missing mov_text sidecar subtitle stream");
  }
  assertCandidateAudio(audioProfile ? [audioProfile] : [], doc.streams, foldChannels);
  let total = { num: 0n, den: 1n };
  const trackByClip = new Map(plan.trimOperations.map((op) => [op.clipId, op.trackId]));
  for (const op of plan.trimOperations) {
    if (op.trackId !== "v1") continue;
    total = {
      num: total.num * BigInt(op.recordRange.duration.den) + BigInt(op.recordRange.duration.num) * total.den,
      den: total.den * BigInt(op.recordRange.duration.den),
    };
  }
  for (const tr of plan.transitionOperations) {
    if (trackByClip.get(tr.leftClipId) !== "v1") continue;
    total = {
      num: total.num * BigInt(tr.duration.den) - BigInt(tr.duration.num) * total.den,
      den: total.den * BigInt(tr.duration.den),
    };
  }
  // A delivery range is cut out of that program, and the encoder was told to
  // produce the slice — so that, not the program, is what the streams must show.
  if (plan.outputRange) {
    total = {
      num: BigInt(plan.outputRange.duration.num),
      den: BigInt(plan.outputRange.duration.den),
    };
  }
  for (const s of doc.streams) {
    if (s.codec_type === "subtitle") continue;
    if (!s.time_base || !Number.isSafeInteger(s.duration_ts) || s.start_pts !== 0) {
      editorFailure("QA_FAILED", "Missing or invalid candidate timeline");
    }
    const base = parseRational(s.time_base);
    // A video-frame boundary can lie between two audio samples (e.g. 29.97 fps).
    const expected = s.codec_type === "audio"
      ? { num: (total.num * 48000n + total.den / 2n) / total.den, den: 48000n }
      : total;
    if (BigInt(s.duration_ts!) * BigInt(base.num) * expected.den !== expected.num * BigInt(base.den)) {
      editorFailure("QA_FAILED", "Candidate stream duration differs from the approved trim");
    }
  }
}

