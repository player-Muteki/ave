import {
  CAPTION_BACKGROUNDS,
  CAPTION_COLORS,
  CAPTION_OUTLINES,
  CAPTION_SIZES,
  CAPTION_ANCHORS,
  ROTATIONS,
  STILL_DEFAULT_SECONDS,
  STILL_ONLY_SEQUENCE_RATE,
  TRANSITION_KINDS,
  type ApprovalRequest,
  type AssetMetadata,
  type CaptionAnchor,
  type CaptionBackground,
  type CaptionColor,
  type CaptionOutline,
  type CaptionSidecarFormat,
  type CaptionSize,
  type EditPlanDraftV1,
  type EditorEvent,
  type JobSnapshot,
  type OutputAudioChannels,
  type OutputMediaKind,
  type OutputQuality,
  type OutputScaling,
  type ProjectSnapshot,
  type Rational,
  type RotationDegrees,
  type SourceAsset,
  type SubtitleMode,
  type TimeRange,
  type TransitionAudioCurve,
  type TransitionKind,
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
  const safeTotal =
    Number.isFinite(totalDurationSec) && totalDurationSec > 0
      ? totalDurationSec
      : Math.max(startSec + durSec, 1);
  const minDur = Math.min(minDurationSec, safeTotal);
  const start = Math.max(
    0,
    Math.min(Number.isFinite(startSec) ? startSec : 0, Math.max(0, safeTotal - minDur)),
  );
  const maxDur = Math.max(minDur, safeTotal - start);
  const duration = Math.max(minDur, Math.min(Number.isFinite(durSec) ? durSec : minDur, maxDur));
  return {
    start: Number(start.toFixed(3)),
    duration: Number(duration.toFixed(3)),
  };
}

export function slideTrimWindow(
  startSec: number,
  durSec: number,
  deltaSec: number,
  totalDurationSec: number,
): { start: number; duration: number } {
  const safeTotal = Math.max(totalDurationSec, durSec, 0.04);
  const safeDur = Math.min(Math.max(0.04, durSec), safeTotal);
  const maxStart = Math.max(0, safeTotal - safeDur);
  const nextStart = Math.max(0, Math.min(maxStart, startSec + deltaSec));
  return {
    start: Number(nextStart.toFixed(3)),
    duration: Number(safeDur.toFixed(3)),
  };
}

export type ProjectHealthBucket =
  | "needs_input"
  | "failed"
  | "running"
  | "attention"
  | "done";

const ACTIVE_STATES = new Set([
  "analyzing",
  "rendering_preview",
  "rendering_final",
  "validating",
  "pausing",
  "paused",
]);

export function deriveProjectHealth(snapshot: ProjectSnapshot | null): ProjectHealthBucket {
  if (!snapshot) return "done";
  if (snapshot.approvals.some((a) => a.status === "pending")) return "needs_input";
  if (snapshot.jobs.some((j) => j.state === "failed")) return "failed";
  if (snapshot.jobs.some((j) => ACTIVE_STATES.has(j.state))) return "running";
  if (
    snapshot.jobs.some(
      (j) => j.state === "awaiting_review" || j.state === "awaiting_delivery_approval",
    )
  ) {
    return "attention";
  }
  return "done";
}

export type RenderBarState = "green" | "yellow" | "red" | "none";

export function deriveRenderBarStatus(
  snapshot: ProjectSnapshot | null,
  dirtyDraft = false,
): RenderBarState {
  if (!snapshot || snapshot.assets.length === 0) return "none";
  if (snapshot.jobs.some((j) => j.state === "failed")) return "red";
  if (dirtyDraft) return "red";
  if (
    snapshot.jobs.some(
      (j) =>
        (j.kind === "preview" || j.kind === "final" || j.kind === "export") &&
        (j.state === "awaiting_review" ||
          j.state === "awaiting_delivery_approval" ||
          j.state === "completed"),
    )
  ) {
    return "green";
  }
  if (
    snapshot.approvals.some((a) => a.status === "pending") ||
    snapshot.jobs.some((j) => ACTIVE_STATES.has(j.state))
  ) {
    return "yellow";
  }
  return "none";
}

export interface GroupedRunEvents {
  id: string;
  label: string;
  events: EditorEvent[];
  terminal: boolean;
}

function appendEventGroups(
  previous: readonly GroupedRunEvents[],
  tail: readonly EditorEvent[],
): GroupedRunEvents[] {
  const groups: GroupedRunEvents[] = previous.slice();
  let bucket: EditorEvent[] = [];
  if (groups.length > 0) {
    const last = groups[groups.length - 1]!;
    if (!last.terminal) {
      groups.pop();
      // Copy so the previously returned group (which React may still hold) is
      // never mutated in place.
      bucket = last.events.slice();
    }
  }

  const flush = () => {
    if (bucket.length === 0) return;
    groups.push({
      id: `grp-${bucket[0]!.eventId}`,
      label: `工具与规划步骤 (${bucket.length})`,
      events: bucket,
      terminal: false,
    });
    bucket = [];
  };

  for (const ev of tail) {
    const isTerminal =
      ev.type === "run.settled" || ev.type === "run.failed" || ev.type === "run.interrupted";
    if (isTerminal) {
      flush();
      groups.push({ id: `term-${ev.eventId}`, label: ev.type, events: [ev], terminal: true });
    } else {
      bucket.push(ev);
    }
  }
  flush();
  return groups;
}

// The agent stream only ever grows: each new event is appended to the array the
// daemon streamed before. Remembering the last grouping lets an append re-use
// every unchanged group object instead of rebuilding the whole projection, so
// memoised rows/chunks above can keep bailing out.
let lastGrouping: {
  input: readonly EditorEvent[];
  count: number;
  groups: GroupedRunEvents[];
} | null = null;

export function groupRunEvents(events: EditorEvent[]): GroupedRunEvents[] {
  const cached = lastGrouping;
  // `count` is stored separately so a caller that appends to the same array in
  // place is detected instead of being served the stale projection.
  if (
    cached !== null &&
    events.length > cached.count &&
    (events === cached.input || isPrefixOf(cached.input, events, cached.count))
  ) {
    const groups = appendEventGroups(cached.groups, events.slice(cached.count));
    lastGrouping = { input: events, count: events.length, groups };
    return groups;
  }
  if (cached !== null && events === cached.input && events.length === cached.count) {
    return cached.groups;
  }
  const groups = appendEventGroups([], events);
  lastGrouping = { input: events, count: events.length, groups };
  return groups;
}

function isPrefixOf(
  prefix: readonly EditorEvent[],
  value: readonly EditorEvent[],
  count: number,
): boolean {
  for (let i = 0; i < count; i += 1) if (prefix[i] !== value[i]) return false;
  return true;
}

export interface ActiveMention {
  kind: "/" | "@";
  query: string;
  start: number;
  end: number;
}

export function findActiveMention(text: string, cursorPos: number): ActiveMention | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  // Line-start slash command
  const slashMatch = /^(\/[^\s]*)$/.exec(before);
  if (slashMatch) {
    return { kind: "/", query: slashMatch[1]!.slice(1), start: 0, end: safeCursor };
  }
  // Anywhere @asset mention preceded by whitespace or start
  const atMatch = /(?:^|\s)(@[^\s]*)$/.exec(before);
  if (atMatch) {
    const token = atMatch[1]!;
    const start = safeCursor - token.length;
    return { kind: "@", query: token.slice(1), start, end: safeCursor };
  }
  return null;
}

export function stepPromptHistory(
  history: string[],
  currentIndex: number,
  direction: "up" | "down",
  draftBackup: string,
): { nextIndex: number; text: string } {
  if (history.length === 0) return { nextIndex: -1, text: draftBackup };
  if (direction === "up") {
    const nextIdx = currentIndex === -1 ? history.length - 1 : Math.max(0, currentIndex - 1);
    return { nextIndex: nextIdx, text: history[nextIdx] ?? "" };
  }
  if (currentIndex === -1) return { nextIndex: -1, text: draftBackup };
  if (currentIndex >= history.length - 1) return { nextIndex: -1, text: draftBackup };
  const nextIdx = currentIndex + 1;
  return { nextIndex: nextIdx, text: history[nextIdx] ?? "" };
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

/**
 * One spoken line authored inside a clip. FilmCraft keeps captions on their own
 * track as a list of `{ range, text }` cues: the cue owns its own span and needs
 * no relation to a clip boundary, so a shot can carry two lines and one line can
 * run across a cut. The band has no separate caption track — a line is anchored
 * to the clip the operator typed it under — so the anchor is the clip and the
 * span is measured from that clip's program start. Blank `fromSec`/`toSec` mean
 * "this clip's first frame" / "this clip's last frame", and a `toSec` past the
 * clip's own length deliberately carries the line across the following cut.
 */
export interface SequenceCaptionLine {
  text: string;
  /** Seconds from this clip's program start; blank starts on its first frame. */
  fromSec?: string;
  /** Seconds from this clip's program start; blank ends on its last frame. */
  toSec?: string;
}

/**
 * One clip of the record-order sequence the workbench concatenates on the main
 * track. `range` is the source window the user picked; the sequence frame grid
 * aligns it before it reaches the plan.
 */
export interface SequenceClip {
  id: string;
  assetId: string;
  assetName: string;
  range: TimeRange;
  /** Clip gain in thousandths of a dB (0 = unity), as the plan's audio operation carries it. */
  gainMilli?: string;
  muted?: boolean;
  /** Lines authored under this clip, in the order they were added. */
  captions?: SequenceCaptionLine[];
  /** Delivery framing: a centred aspect crop plus a quarter-turn rotation. */
  framing?: SequenceFraming;
  /**
   * Fade in/out length in seconds, as typed. One length drives both the picture
   * (`fade` on the segment) and its sound (`afade`), because a fade to black
   * with no audio ramp reads as a mistake.
   */
  fadeIn?: string;
  fadeOut?: string;
  /**
   * The transition at the cut before this clip: `undefined` follows the band's
   * chosen kind, `false` is a hard cut, and a kind overrides it for this join
   * only. FilmCraft keeps transitions per cut (`Track.transitions`), so one
   * sequence can dissolve at a join and dip through black at the next.
   */
  transitionIn?: SequenceTransitionKind | false;
  /**
   * Playback speed as a ladder key ("0.5" / "1" / "2"), `undefined` = 1×. The
   * clip's `range.duration` stays its timeline length, so a 2× clip consumes
   * twice as much source — FilmCraft's `TrackItem.duration × speed`.
   */
  speed?: string;
  /**
   * Play this segment backwards. FilmCraft keeps `reverse` as its own column
   * next to `speed`, so the two compose: the source window is unchanged and the
   * renderer plays it from its end before the speed stage.
   */
  reverse?: boolean;
  /**
   * Freeze this clip's picture, as FilmCraft's `TrackItem.frame_hold` does: every
   * frame shows the clip's first source frame while the sound plays on. A frozen
   * picture has no direction and no speed, so `reverse` and a non-1× `speed` are
   * refused rather than silently dropped.
   */
  hold?: boolean;
  /**
   * The transition's own length at this cut, in seconds as typed. FilmCraft
   * keeps `duration` on each `Transition` asset, so one sequence can dissolve
   * slowly at one join and quickly at the next; `undefined` follows the band's
   * length. Floored to the grid and clamped to half of both neighbours, exactly
   * like the band's own length.
   */
  transitionLength?: string;
}

/**
 * Delivery framing for one clip. FilmCraft's Motion effect is the general form
 * (`scale` as a percentage, a continuous `rotation` around an anchor); this
 * profile guarantees only what `crop` and `transpose` express exactly: a centred
 * crop to a social aspect and quarter-turn rotations.
 */
export interface SequenceFraming {
  aspect: SequenceFrameAspect;
  rotation: SequenceRotation;
}

export type SequenceFrameAspect = "source" | "9:16" | "1:1" | "4:5";
/** Quarter turns, in the contract's own vocabulary. */
export type SequenceRotation = RotationDegrees;

export const SEQUENCE_ASPECT_LABEL: Record<SequenceFrameAspect, string> = {
  source: "原画",
  "9:16": "9:16",
  "1:1": "1:1",
  "4:5": "4:5",
};

const ASPECT_RATIO: Record<Exclude<SequenceFrameAspect, "source">, number> = {
  "9:16": 9 / 16,
  "1:1": 1,
  "4:5": 4 / 5,
};

/**
 * Re-time one sequence clip's source window. Only the fields passed are
 * replaced, so an operator can retype the in-point without losing a duration.
 * The daemon still owns the real bounds (`get_asset_metadata` resolves the
 * window against the asset), so an impossible window is refused there instead of
 * being silently clamped here.
 */
export function updateSequenceRange(
  clip: SequenceClip,
  patch: { start?: string; duration?: string },
): SequenceClip {
  const start = patch.start === undefined ? clip.range.start : parseSeconds(patch.start);
  const duration =
    patch.duration === undefined ? clip.range.duration : parseSeconds(patch.duration);
  if (duration.num === "0") throw new Error("片段时长必须大于零。");
  if (start.num.startsWith("-")) throw new Error("片段入点不能为负。");
  return { ...clip, range: { start, duration } };
}

/** `0.50` — the editable form of a rational source window. */
export function rangeSeconds(value: Rational): string {
  return (Number(value.num) / Number(value.den)).toFixed(2);
}

/** Bounds of an authored transition: a tenth of a second up to two seconds. */
export const MIN_TRANSITION_SECONDS = 0.1;
export const MAX_TRANSITION_SECONDS = 2;

/**
 * Read a transition duration the operator typed. This only checks the shape and
 * the profile's bounds; whole-frame alignment stays with `sequenceTransitions`,
 * which floors to the sequence grid and clamps to half of each neighbour.
 */
export function parseTransitionSeconds(value: string): Rational {
  const seconds = Number(value.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("转场时长必须是正数（秒）。");
  }
  if (seconds < MIN_TRANSITION_SECONDS || seconds > MAX_TRANSITION_SECONDS) {
    throw new Error(
      `转场时长需在 ${MIN_TRANSITION_SECONDS}–${MAX_TRANSITION_SECONDS} 秒之间。`,
    );
  }
  const hundredths = Math.round(seconds * 100);
  return { num: String(hundredths), den: "100" };
}

/** Quarter turns in click order, so one button cycles through all four. */
export function nextSequenceRotation(current: SequenceRotation | undefined): SequenceRotation {
  const order: readonly SequenceRotation[] = ROTATIONS;
  return order[(order.indexOf(current ?? "0") + 1) % order.length]!;
}

/** Sidecar (`mov_text`) or burned-in subtitles, mirroring the plan's cue mode. */
export type SequenceCaptionMode = SubtitleMode;

/**
 * Where a burned-in cue is drawn and how large it is. `size` is a tier, not a
 * pixel height: the renderer scales it with the delivered frame, so the preview
 * and the exported cut read the same.
 */
export interface SequenceCaptionStyle {
  anchor: CaptionAnchor;
  size: CaptionSize;
  /** Text colour; `white` is the renderer's default and stays out of the plan. */
  color?: CaptionColor;
  /** Edge width; `thin` is the renderer's hairline default. */
  outline?: CaptionOutline;
  /** FilmCraft's `background`: a 75 % black box behind the line instead of an edge. */
  background?: CaptionBackground;
}

/** The band's pickers read the contract's tuples, so a new tier cannot be missed. */
export const SEQUENCE_CAPTION_COLORS = CAPTION_COLORS;
export const SEQUENCE_CAPTION_OUTLINES = CAPTION_OUTLINES;
export const SEQUENCE_CAPTION_BACKGROUNDS = CAPTION_BACKGROUNDS;
export const SEQUENCE_CAPTION_ANCHORS = CAPTION_ANCHORS;
export const SEQUENCE_CAPTION_SIZES = CAPTION_SIZES;

export const DEFAULT_SEQUENCE_CAPTION_STYLE: SequenceCaptionStyle = {
  anchor: "bottom",
  size: "medium",
  color: "white",
  outline: "thin",
  background: "none",
};

/** What the caption row hands to the plan builder. */
export interface SequenceCaptionSettings {
  mode: SequenceCaptionMode;
  style?: SequenceCaptionStyle;
}

/**
 * Transition kinds the preview profile renders at a cut. `crossfade` blends the
 * two shots (`xfade=transition=fade`); `fade` dips through black
 * (`xfade=transition=fadeblack`); `wipe` sweeps a hard edge across the frame
 * (`wiperight`) and `slide` pushes the outgoing shot out with the new one
 * (`slideright`); `fadeWhite` dips through white (`xfade=transition=fadewhite`),
 * the FilmCraft `dip_to_white` next to `dip_to_black`. The last three are
 * FilmCraft's `Dissolve`, `Wipe` and `Slide` folders,
 * restricted to the direction this profile draws (the boundary moves right, so
 * the new shot arrives from the left).
 */
export type SequenceTransitionKind = TransitionKind;

/** Every kind the label map must name, in the contract's order. */
export const SEQUENCE_TRANSITION_KINDS = TRANSITION_KINDS;

/** What the band's transition picker holds: one of the contract kinds, or "none". */
export type SequenceTransitionChoice = SequenceTransitionKind | "none";

export const SEQUENCE_TRANSITION_LABEL: Record<TransitionKind, string> = {
  crossfade: "交叉淡化",
  fade: "黑场过渡",
  fadeWhite: "白场过渡",
  wipe: "擦除",
  slide: "推入",
};

/** Track-level audio state (the A1 strip), applied to the mixed program. */
export interface SequenceAudioTrackSetting {
  gainMilli: string;
  mute: boolean;
}

/**
 * Delivery sizes the band offers. FilmCraft keeps width/height in
 * `SequenceSettings`, so the frame is a property of the sequence rather than of
 * whichever clip happens to be first; `null` keeps the daemon's default (the
 * geometry the main-track segments already carry).
 */
export interface SequenceOutputFrame {
  key: string;
  label: string;
  width: number | null;
  height: number | null;
}

export const SEQUENCE_OUTPUT_FRAMES: readonly SequenceOutputFrame[] = [
  { key: "source", label: "原素材", width: null, height: null },
  { key: "1080p", label: "1920×1080", width: 1920, height: 1080 },
  { key: "720p", label: "1280×720", width: 1280, height: 720 },
  { key: "portrait", label: "1080×1920", width: 1080, height: 1920 },
  { key: "square", label: "1080×1080", width: 1080, height: 1080 },
];

export function outputFrameFor(key: string): { width: number; height: number } | null {
  const frame = SEQUENCE_OUTPUT_FRAMES.find((candidate) => candidate.key === key);
  if (!frame) throw new Error(`未知的成片尺寸：${key}。`);
  return frame.width === null || frame.height === null
    ? null
    : { width: frame.width, height: frame.height };
}

/**
 * How the picture fills the delivery frame — FilmCraft's `ExportSettings.scaling`.
 * `fit` (the default, and what every earlier plan did) is letterboxing, `fill`
 * crops the overflow, `stretch` distorts. The keys are the band's; the plan
 * carries the FilmCraft names (`scaleToFit` / `scaleToFill` / `stretchToFill`).
 */
export interface SequenceOutputScaling {
  key: "fit" | "fill" | "stretch";
  label: string;
  plan: OutputScaling;
}

export const SEQUENCE_OUTPUT_SCALINGS: readonly SequenceOutputScaling[] = [
  { key: "fit", label: "信箱", plan: "scaleToFit" },
  { key: "fill", label: "裁满", plan: "scaleToFill" },
  { key: "stretch", label: "拉伸", plan: "stretchToFill" },
];

/**
 * Delivery frame rates the band offers — FilmCraft's `ExportSettings.frame_rate`
 * ("None = Match Source"). This is the rate the *file* is encoded at; the editing
 * grid stays whatever `帧率` pinned, so shipping a 25 fps edit as 30 fps does not
 * re-time a single cut.
 */
export interface SequenceDeliveryRate {
  key: string;
  label: string;
  rate: Rational | null;
}

export const SEQUENCE_DELIVERY_RATES: readonly SequenceDeliveryRate[] = [
  { key: "grid", label: "跟随栅格", rate: null },
  { key: "24", label: "24p", rate: { num: "24", den: "1" } },
  { key: "25", label: "25p", rate: { num: "25", den: "1" } },
  { key: "30", label: "30p", rate: { num: "30", den: "1" } },
  { key: "50", label: "50p", rate: { num: "50", den: "1" } },
  { key: "60", label: "60p", rate: { num: "60", den: "1" } },
];

/**
 * What the delivered file *is* — FilmCraft's `Format::is_audio_only()`: a video
 * file (the default) or sound only. The band's key `video` means "leave the field
 * out", which is what every earlier plan did.
 */
export interface SequenceOutputMedia {
  key: OutputMediaKind;
  label: string;
}

export const SEQUENCE_OUTPUT_MEDIA: readonly SequenceOutputMedia[] = [
  { key: "video", label: "视频" },
  { key: "audio", label: "纯音频" },
];

/** The plan value for a band key; `undefined` keeps the file a video file. */
export function outputMediaFor(key: string): "audio" | undefined {
  if (key === "video") return undefined;
  if (key === "audio") return "audio";
  throw new Error(`未知的交付介质：${key}。`);
}

/** The plan value for a band key; `null` keeps the program's own rate. */
export function outputRateFor(key: string): Rational | undefined {
  if (key === "grid") return undefined;
  const choice = SEQUENCE_DELIVERY_RATES.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的交付帧率：${key}。`);
  return choice.rate ?? undefined;
}

/** The plan value for a band key; `undefined` keeps the daemon's letterbox default. */
export function outputScalingFor(key: string): SequenceOutputScaling["plan"] | undefined {
  if (key === "fit") return undefined;
  const choice = SEQUENCE_OUTPUT_SCALINGS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的成片铺满方式：${key}。`);
  return choice.plan;
}

/** Which corner a picture-in-picture overlay sits in. */
export type OverlayCorner = "tl" | "tr" | "bl" | "br";

export const OVERLAY_CORNER_LABEL: Record<OverlayCorner, string> = {
  tl: "左上",
  tr: "右上",
  bl: "左下",
  br: "右下",
};

/** Overlay width as a share of the main frame: the three sizes the band offers. */
export const OVERLAY_SIZE_PERCENTS = [25, 33, 50] as const;
export type OverlaySizePercent = (typeof OVERLAY_SIZE_PERCENTS)[number];

/**
 * One picture-in-picture clip on the overlay track. FilmCraft composites extra
 * video tracks and positions them with the Motion `position`/`scale` pair; this
 * profile keeps the same idea with two discrete knobs — a corner and a share of
 * the frame — because the overlay offsets in the plan are integers.
 */
export interface SequenceOverlay {
  clip: SequenceClip;
  corner: OverlayCorner;
  sizePercent: OverlaySizePercent;
  /** Program time the overlay appears, in seconds as typed (0 = from the top). */
  start: string;
  /**
   * Fade in/out length in seconds, as typed. On an upper track a fade is an
   * *alpha* ramp (FilmCraft's opacity effect on an overlay clip), not the
   * main-track dim-to-black: the card appears and disappears instead of turning
   * into a black rectangle over the picture.
   */
  fadeIn?: string;
  fadeOut?: string;
}

/**
 * Structural equality for two clip lists, ignoring key order: the band builds the
 * next clip with `{ ...clip, field }`, which inserts the new key where the parsed
 * plan would have had it, so a plain `JSON.stringify` comparison would report an
 * edit where nothing changed and fill the undo stack with no-ops.
 */
export function sameSequenceClips(
  a: readonly SequenceClip[],
  b: readonly SequenceClip[],
): boolean {
  if (a.length !== b.length) return false;
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.entries(item as Record<string, unknown>).sort(([left], [right]) =>
              left.localeCompare(right),
            ),
          )
        : item,
    );
  return a.every((clip, index) => canonical(clip) === canonical(b[index]));
}

/**
 * One undoable step of the sequence band: FilmCraft's `History` keeps whole
 * project snapshots, and a step there is "the project before the edit" (undo) or
 * "after it" (redo) plus the label of the command that made it, which is what the
 * History panel draws. The band edits exactly one value — the clip list — so a
 * step is a clip list and the label the operator can read.
 */
export interface SequenceEditStep {
  label: string;
  clips: SequenceClip[];
}

export interface SequenceEditHistory {
  undo: SequenceEditStep[];
  redo: SequenceEditStep[];
  /**
   * The key of the last step a continuous gesture folds into. Typing `0.6` into a
   * length field is three keystrokes but one undo step; FilmCraft does the same
   * with `History.merge_key` for fader drags.
   */
  mergeKey?: string;
}

/** How many steps the band keeps, newest last. */
export const SEQUENCE_HISTORY_LIMIT = 50;

export function emptySequenceEditHistory(): SequenceEditHistory {
  return { undo: [], redo: [] };
}

/**
 * Record one edit. A step that changed nothing is not a step, a new edit drops
 * the redo branch (like every editor), and a gesture with the same merge key
 * extends the previous step instead of adding one — it keeps the earliest "before"
 * snapshot so one undo rewinds the whole gesture.
 */
export function recordSequenceEdit(
  history: SequenceEditHistory,
  before: readonly SequenceClip[],
  after: readonly SequenceClip[],
  label: string,
  mergeKey?: string,
): SequenceEditHistory {
  if (sameSequenceClips(before, after)) return history;
  // FilmCraft merges only when the key *and* the label of the top step match, so a
  // gesture cannot swallow an unrelated edit that happened to reuse the key.
  const merging =
    mergeKey !== undefined &&
    mergeKey === history.mergeKey &&
    history.undo[history.undo.length - 1]?.label === label;
  const undo = merging
    ? [
        ...history.undo.slice(0, -1),
        { label, clips: history.undo[history.undo.length - 1]!.clips },
      ]
    : [...history.undo, { label, clips: [...before] }];
  return {
    undo: undo.slice(Math.max(0, undo.length - SEQUENCE_HISTORY_LIMIT)),
    redo: [],
    ...(mergeKey === undefined ? {} : { mergeKey }),
  };
}

/** What undo/redo hand back: the clip list to show, the history to keep, the label. */
export interface SequenceHistoryMove {
  clips: SequenceClip[];
  history: SequenceEditHistory;
  label: string;
}

/** Step back one edit, moving the current clips onto the redo stack. */
export function undoSequenceEdit(
  history: SequenceEditHistory,
  current: readonly SequenceClip[],
): SequenceHistoryMove | null {
  const step = history.undo[history.undo.length - 1];
  if (!step) return null;
  return {
    clips: step.clips,
    label: step.label,
    history: {
      undo: history.undo.slice(0, -1),
      redo: [...history.redo, { label: step.label, clips: [...current] }],
    },
  };
}

/** Step forward again into the branch undo left behind. */
export function redoSequenceEdit(
  history: SequenceEditHistory,
  current: readonly SequenceClip[],
): SequenceHistoryMove | null {
  const step = history.redo[history.redo.length - 1];
  if (!step) return null;
  return {
    clips: step.clips,
    label: step.label,
    history: {
      undo: [...history.undo, { label: step.label, clips: [...current] }],
      redo: history.redo.slice(0, -1),
    },
  };
}

/** What the band's undo/redo buttons show: availability and the step they name. */
export function describeSequenceHistory(history: SequenceEditHistory): {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string;
  redoLabel: string;
} {
  const undoStep = history.undo[history.undo.length - 1];
  const redoStep = history.redo[history.redo.length - 1];
  return {
    canUndo: undoStep !== undefined,
    canRedo: redoStep !== undefined,
    undoLabel: undoStep?.label ?? "",
    redoLabel: redoStep?.label ?? "",
  };
}

/**
 * The slice of the program this plan delivers — FilmCraft's
 * `ExportSettings.range`: the timeline keeps its length, and the range only
 * decides which part of it is written out. Both edges are floored to the sequence
 * grid because the renderer turns them into frame boundaries, and an empty pair of
 * fields means "the whole program", which is what every plan did before the knob
 * existed.
 */
export function sequenceDeliveryRange(
  startSeconds: string | undefined,
  lengthSeconds: string | undefined,
  rate: Rational | null,
): { start: Rational; duration: Rational } | undefined {
  const start = (startSeconds ?? "").trim();
  const length = (lengthSeconds ?? "").trim();
  if (start === "" && length === "") return undefined;
  if (!rate) {
    throw new Error("成片区间需要序列帧栅格：先把序列帧率定下来，再写区间的起止。");
  }
  const frames = (duration: Rational) => framesOnGrid(duration, rate);
  const from = frames(parseSeconds(start === "" ? "0" : start));
  if (from < 0n) throw new Error("成片区间起点不能为负。");
  const frameRate = `${rate.num}/${rate.den}`;
  if (length === "") {
    throw new Error("成片区间写了起点就要写长度（秒）。");
  }
  const count = frames(parseSeconds(length));
  if (count <= 0n) {
    throw new Error(`成片区间至少要一整帧：序列帧率 ${frameRate} 下写更长的秒数。`);
  }
  return { start: durationOfFrames(from, rate), duration: durationOfFrames(count, rate) };
}

/**
 * The dissolved program length: a transition ends on its cut, so each one takes
 * its own length out of the sum of the record ranges. The band's cursor, the
 * overlay and the delivery marks are all measured on this clock.
 */
export function dissolvedProgramSeconds(
  totalSec: number,
  cuts: readonly { seconds: number }[],
): number {
  return Math.max(0, cuts.reduce((total, cut) => total - cut.seconds, totalSec));
}

/**
 * FilmCraft's `Sequence.mark_in` / `mark_out`, in seconds of the dissolved
 * program. They are the delivery range whenever no range is typed: the In point
 * defaults to the program start, the Out point to its end, and the Out point is
 * *inclusive* — `export_range` adds one frame to it, so marking the frame at
 * 1.5 s on 25 fps delivers through that frame (1.54 s).
 *
 * The marks are cut to the program so a stale mark cannot ask for a range the
 * renderer will fall short of (the daemon's QA compares the streams to the
 * approved range). Two mistakes are refused rather than clamped, because the
 * band's marks are two buttons pressed in any order: an In point past the end,
 * and an Out point before the In point — the latter would otherwise collapse to
 * a single frame, which reads as "the button did nothing".
 */
export function sequenceMarkedRange(
  markInSeconds: number | null,
  markOutSeconds: number | null,
  rate: Rational | null,
  programSeconds: number,
): { start: Rational; duration: Rational } | undefined {
  if (markInSeconds === null && markOutSeconds === null) return undefined;
  if (!rate) throw new Error("入点/出点要落在序列帧栅格上：先把序列帧率定下来。");
  const fps = Number(rate.num) / Number(rate.den);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("序列帧率不可用，入点/出点对不齐帧。");
  }
  // A mark is a time the operator read off the band, so it floors like every
  // other program time; the epsilon keeps 0.1 × 25 from landing on 2.9999.
  const frameAt = (seconds: number) => Math.floor(Math.max(0, seconds) * fps + 1e-9);
  const programFrames = Math.max(1, frameAt(programSeconds));
  const inFrame = frameAt(markInSeconds ?? 0);
  if (inFrame >= programFrames) {
    throw new Error(
      `入点要落在成片之内：成片只有 ${secondsToCleanString(programSeconds, 2)}s。`,
    );
  }
  const outFrame = markOutSeconds === null ? programFrames - 1 : frameAt(markOutSeconds);
  if (outFrame < inFrame) {
    throw new Error("出点不能早于入点：把出点标在入点之后。");
  }
  return {
    start: durationOfFrames(BigInt(inFrame), rate),
    duration: durationOfFrames(BigInt(Math.min(outFrame, programFrames - 1) + 1 - inFrame), rate),
  };
}

/**
 * Floor a program time to the sequence grid: the band shows the time the
 * renderer will actually use, not the keystroke that produced it.
 */
export function floorToSequenceFrames(seconds: number, rate: Rational | null): number {
  if (!rate) return seconds;
  const fps = Number(rate.num) / Number(rate.den);
  if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(seconds)) return seconds;
  return Math.floor(seconds * fps) / fps;
}

/**
 * Fade lengths the band offers. FilmCraft keeps the picture transition
 * (`default_transition_duration_frames`) and the audio one
 * (`default_audio_transition_duration`) apart; the preview profile collapses
 * them into one length per clip.
 */
export const SEQUENCE_FADE_SECONDS = [0, 0.2, 0.5, 1] as const;

/** One click steps a clip's fade through 0 → 0.2 → 0.5 → 1 → 0 seconds. */
export function nextFadeSeconds(value: string | undefined): string {
  const current = Number(value ?? "0") || 0;
  const index = SEQUENCE_FADE_SECONDS.findIndex((seconds) => seconds === current);
  const next = SEQUENCE_FADE_SECONDS[(index + 1) % SEQUENCE_FADE_SECONDS.length]!;
  return String(next);
}

const OVERLAY_CORNERS = Object.keys(OVERLAY_CORNER_LABEL) as OverlayCorner[];

/** One click moves the overlay to the next corner, clockwise from top-left. */
export function nextOverlayCorner(corner: OverlayCorner): OverlayCorner {
  const index = OVERLAY_CORNERS.indexOf(corner);
  return OVERLAY_CORNERS[(index + 1) % OVERLAY_CORNERS.length]!;
}

/** One click steps the overlay through 25% → 33% → 50% → 25% of the frame. */
export function nextOverlaySize(percent: OverlaySizePercent): OverlaySizePercent {
  const index = OVERLAY_SIZE_PERCENTS.indexOf(percent);
  return OVERLAY_SIZE_PERCENTS[(index + 1) % OVERLAY_SIZE_PERCENTS.length]!;
}

/**
 * Encoder tiers the band offers for the final render. FilmCraft puts the same
 * choice in `ExportSettings` (bitrate mode + kbps, with named presets); this
 * profile authors a CRF tier because the encoder is constant-quality anyway.
 */
export interface SequenceOutputQuality {
  key: OutputQuality;
  label: string;
  crf: number;
}

export const SEQUENCE_OUTPUT_QUALITIES: readonly SequenceOutputQuality[] = [
  { key: "high", label: "高（CRF 18）", crf: 18 },
  { key: "standard", label: "标准（CRF 23）", crf: 23 },
  { key: "light", label: "轻（CRF 28）", crf: 28 },
];

/**
 * Delivery loudness targets the band offers. FilmCraft ships the same numbers as
 * `LoudnessNormalization.target_lufs` (its short-form presets normalize to −14
 * LUFS); `off` leaves the mix exactly as it was edited.
 */
export interface SequenceOutputLoudness {
  key: string;
  label: string;
  /** LUFS; `null` means "do not touch the mix". */
  lufs: Rational | null;
}

export const SEQUENCE_OUTPUT_LOUDNESS: readonly SequenceOutputLoudness[] = [
  { key: "off", label: "原样", lufs: null },
  { key: "-14", label: "−14 LUFS（网络）", lufs: { num: "-14", den: "1" } },
  { key: "-16", label: "−16 LUFS（播客）", lufs: { num: "-16", den: "1" } },
  { key: "-18", label: "−18 LUFS（手机）", lufs: { num: "-18", den: "1" } },
  { key: "-23", label: "−23 LUFS（广播）", lufs: { num: "-23", den: "1" } },
];

export function outputLoudnessFor(key: string): Rational | null {
  const tier = SEQUENCE_OUTPUT_LOUDNESS.find((candidate) => candidate.key === key);
  if (!tier) throw new Error(`未知的响度档位：${key}。`);
  return tier.lufs;
}

/**
 * Caption files the delivery can carry next to the media. FilmCraft's
 * `Captions ▸ Create Sidecar File` offers exactly these two, and the file is the
 * cue list itself — so it is the one way a sound-only delivery can ship captions.
 */
export interface SequenceCaptionSidecar {
  key: string;
  label: string;
  /** `null` writes no file; otherwise the extension/format of the sidecar. */
  format: CaptionSidecarFormat | null;
}

export const SEQUENCE_CAPTION_SIDECARS: readonly SequenceCaptionSidecar[] = [
  { key: "none", label: "不导出", format: null },
  { key: "srt", label: "SRT", format: "srt" },
  { key: "vtt", label: "WebVTT", format: "vtt" },
];

/**
 * Keyframe intervals the band offers, in seconds. FilmCraft keeps the number as
 * frames (`keyframe_distance`); the band authors seconds because that is the unit a
 * person delivers in, and the plan converts at the delivery rate.
 */
export interface SequenceKeyframeChoice {
  key: string;
  label: string;
  /** Seconds between keyframes; `null` keeps the encoder's own default. */
  seconds: number | null;
}

export const SEQUENCE_KEYFRAME_CHOICES: readonly SequenceKeyframeChoice[] = [
  { key: "auto", label: "默认", seconds: null },
  { key: "1", label: "每 1 秒", seconds: 1 },
  { key: "2", label: "每 2 秒", seconds: 2 },
  { key: "4", label: "每 4 秒", seconds: 4 },
  { key: "10", label: "每 10 秒", seconds: 10 },
];

export function keyframeSecondsFor(key: string): number | null {
  const choice = SEQUENCE_KEYFRAME_CHOICES.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的关键帧档位：${key}。`);
  return choice.seconds;
}

/**
 * Video bitrate ceilings the band offers, in kbps. FilmCraft authors a target and
 * a maximum together (`bitrate_kbps` + `max_bitrate_kbps`); AVE's delivery is
 * constant quality, so only the ceiling is a choice and the picture keeps what it
 * needs inside it.
 */
export interface SequenceBitrateCap {
  key: string;
  label: string;
  /** kbps ceiling; `null` writes no cap and lets the CRF tier decide alone. */
  kbps: number | null;
}

export const SEQUENCE_BITRATE_CAPS: readonly SequenceBitrateCap[] = [
  { key: "auto", label: "不限", kbps: null },
  { key: "4000", label: "4 Mbps", kbps: 4000 },
  { key: "8000", label: "8 Mbps", kbps: 8000 },
  { key: "12000", label: "12 Mbps", kbps: 12000 },
  { key: "20000", label: "20 Mbps", kbps: 20000 },
];

/**
 * H.264 levels the band can declare (level × 10). FilmCraft keeps the same
 * number in `ExportSettings.h264_level` and raises a level below what the stream
 * needs; the band offers the levels platforms quote, plus "auto" (libx264 picks).
 */
export interface SequenceH264Level {
  key: string;
  label: string;
  /** Level × 10; `null` lets the encoder choose. */
  level: number | null;
}

export const SEQUENCE_H264_LEVELS: readonly SequenceH264Level[] = [
  { key: "auto", label: "自动", level: null },
  { key: "31", label: "3.1", level: 31 },
  { key: "40", label: "4.0", level: 40 },
  { key: "41", label: "4.1", level: 41 },
  { key: "51", label: "5.1", level: 51 },
];

export function h264LevelFor(key: string): number | null {
  const choice = SEQUENCE_H264_LEVELS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的 H.264 级别档位：${key}。`);
  return choice.level;
}

/**
 * Pixel aspects the band can signal on the delivered file. FilmCraft keeps the
 * same number in `ExportSettings.pixel_aspect` ("None = square pixels", written
 * into the H.264 VUI) and reduces it to lowest terms before use; the band offers
 * the shapes an anamorphic master actually needs, square being the default.
 */
export interface SequencePixelAspect {
  key: string;
  label: string;
  /** Pixel width over height; `null` keeps square pixels. */
  par: Rational | null;
}

export const SEQUENCE_PIXEL_ASPECTS: readonly SequencePixelAspect[] = [
  { key: "auto", label: "方形", par: null },
  { key: "4:3", label: "4:3", par: { num: "4", den: "3" } },
  { key: "2:1", label: "2:1", par: { num: "2", den: "1" } },
];

export function pixelAspectFor(key: string): Rational | null {
  const choice = SEQUENCE_PIXEL_ASPECTS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的像素比档位：${key}。`);
  return choice.par;
}

/**
 * How many channels the delivered file carries. FilmCraft keeps the number in
 * `AudioSettings.channels` (1 / 2 / 6) and folds the sequence mix to it in
 * `crates/export/src/audio_out.rs`; AVE's mix is stereo, so `mono` and `stereo`
 * are the two the renderer can honour. `stereo` is the default a plan that says
 * nothing gets, so the band keeps "跟随" as its own key.
 */
export interface SequenceAudioChannels {
  key: string;
  label: string;
  /** Channels for the delivered stream; `null` leaves the mix's own layout. */
  channels: OutputAudioChannels | null;
}

export const SEQUENCE_AUDIO_CHANNELS: readonly SequenceAudioChannels[] = [
  { key: "mix", label: "跟随混音", channels: null },
  { key: "mono", label: "单声道", channels: "mono" },
  { key: "stereo", label: "立体声", channels: "stereo" },
];

export function audioChannelsFor(key: string): OutputAudioChannels | null {
  const choice = SEQUENCE_AUDIO_CHANNELS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的声道档位：${key}。`);
  return choice.channels;
}

/**
 * Gain curves of the sound across a transition. FilmCraft keeps them as audio
 * transition effects (`constant_gain`, `constant_power`, `exponential_fade`);
 * AVE offers the two that map faithfully onto FFmpeg's `acrossfade` curves, and
 * `constantGain` is what every earlier plan rendered.
 */
export interface SequenceAudioCurve {
  key: TransitionAudioCurve;
  label: string;
}

export const SEQUENCE_AUDIO_CURVES: readonly SequenceAudioCurve[] = [
  { key: "constantGain", label: "等增益" },
  { key: "constantPower", label: "等功率" },
];

export function audioCurveFor(key: string): TransitionAudioCurve {
  const choice = SEQUENCE_AUDIO_CURVES.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的转场音频曲线：${key}。`);
  return choice.key;
}

export function bitrateCapFor(key: string): number | null {
  const choice = SEQUENCE_BITRATE_CAPS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的码率上限档位：${key}。`);
  return choice.kbps;
}

export function captionSidecarFor(key: string): "srt" | "vtt" | null {
  const choice = SEQUENCE_CAPTION_SIDECARS.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的字幕文件格式：${key}。`);
  return choice.format;
}

export function outputQualityFor(key: string): "high" | "standard" | "light" | null {
  if (key === "default") return null;
  const tier = SEQUENCE_OUTPUT_QUALITIES.find((candidate) => candidate.key === key);
  if (!tier) throw new Error(`未知的画质档位：${key}。`);
  return tier.key;
}

/**
 * The razor as the band calls it: describe the sequence, build the transitions
 * the band would submit (a broken transition set should not stop a cut, so it
 * falls back to hard cuts), then split at the program second.
 */
export function razorSequence(
  project: ProjectSnapshot,
  clips: readonly SequenceClip[],
  atSeconds: number,
  transition: {
    kind: SequenceTransitionKind;
    duration: Rational;
    audioCurve?: "constantGain" | "constantPower";
  } | null,
  rate: Rational | null = null,
): { sequence: SequenceClip[]; index: number; atSeconds: number } | null {
  if (clips.length === 0) return null;
  const view = describeSequence(project, clips, rate);
  let transitions: EditPlanDraftV1["transitionOperations"] = [];
  if (transition) {
    try {
      transitions = sequenceTransitions(
        project,
        view,
        transition.kind,
        transition.duration,
        transition.audioCurve,
      );
    } catch {
      transitions = [];
    }
  }
  return splitSequenceAt(view, transitions, atSeconds);
}

/** What the band hands to the plan builder. */
export interface SequenceDraftOptions {
  /** The authored sequence grid; absent follows the footage. */
  rate?: Rational | null;
  /**
   * The slice of the program to deliver. Absent writes the whole program, which
   * is what FilmCraft's `ExportSettings.range` defaults to as well.
   */
  range?: { start: Rational; duration: Rational };
  transition?: {
    kind: SequenceTransitionKind;
    duration: Rational;
    /** Gain curve of the sound across the cut; absent is the linear crossfade. */
    audioCurve?: "constantGain" | "constantPower";
  } | null;
  captions?: SequenceCaptionSettings | null;
  audioTrack?: SequenceAudioTrackSetting | null;
  outputFrame?: { width: number; height: number } | null;
  /** How the picture fills the authored frame; absent letterboxes (the default). */
  scaling?: "scaleToFit" | "scaleToFill" | "stretchToFill" | null;
  /** Whether the delivery carries sound at all; absent keeps the audio stream. */
  audio?: boolean | null;
  /** Channels the delivered file carries; absent keeps the mix's own layout. */
  channels?: "mono" | "stereo" | null;
  /** The rate the file is encoded at; absent keeps the program's own rate. */
  deliveryRate?: Rational | null;
  /** `"audio"` writes a sound-only file; absent writes a video file. */
  media?: "audio" | null;
  overlay?: SequenceOverlay | null;
  quality?: "high" | "standard" | "light" | null;
  /** Target integrated loudness of the delivery; absent leaves the mix alone. */
  loudness?: Rational | null;
  /** A caption file next to the delivery (`srt`/`vtt`); absent writes none. */
  captionSidecar?: "srt" | "vtt" | null;
  /** Seconds between keyframes in the delivered file; absent keeps the default. */
  keyframeSeconds?: number | null;
  /** kbps ceiling on the delivered picture; absent writes no cap. */
  maxBitrateKbps?: number | null;
  /** Key every frame of the delivery (an edit-friendly intermediate). */
  intraOnly?: boolean | null;
  /** Pixel aspect the delivered file signals; absent keeps square pixels. */
  pixelAspect?: Rational | null;
  /** H.264 level ×10 the delivered stream declares; absent lets x264 pick. */
  h264Level?: number | null;
}

/**
 * One track-level audio operation when the A1 strip is not at unity: a fader, a
 * mute, or both. It rides in `audioTrackOperations` — after the segment mix —
 * rather than being folded into every clip's `audioOperations`, so unmuting one
 * clip later cannot resurrect audio the track deliberately silenced.
 */
function sequenceAudioTrackOperations(
  setting: SequenceAudioTrackSetting | null | undefined,
): EditPlanDraftV1["audioTrackOperations"] {
  if (!setting) return [];
  const mute = Boolean(setting.mute);
  const gainMilli = setting.gainMilli ?? "0";
  if (!/^-?(0|[1-9][0-9]*)$/.test(gainMilli)) {
    throw new Error(`音轨增益「${gainMilli}」必须是整数毫分贝。`);
  }
  if (Math.abs(Number(gainMilli)) > 60_000) {
    throw new Error("音轨增益不能超过 ±60 dB。");
  }
  if (!mute && Number(gainMilli) === 0) return [];
  return [
    {
      opId: "atrack-seq-1",
      order: "1",
      trackId: "v1",
      gainMilli: mute ? "0" : gainMilli,
      mute,
    },
  ];
}

export interface SequenceClipView {
  clip: SequenceClip;
  sourceRange: TimeRange;
  recordRange: TimeRange;
  /** Effective clip gain in thousandths of a dB; muted clips report "0". */
  gainMilli: string;
  muted: boolean;
  /** True when the clip is one still picture held for its whole slot. */
  still: boolean;
  /** The clip's playback speed (1× when it was never set). */
  speed: Rational;
  /** Whole frames on the sequence grid, or null when the grid is unknown. */
  frameCount: string | null;
  /** True when the grid floored the requested duration to a whole frame count. */
  aligned: boolean;
}

export interface SequenceView {
  /** First clip's constant frame rate: the grid every segment is encoded on. */
  rate: Rational | null;
  clips: SequenceClipView[];
  totalSec: number;
  totalDuration: Rational;
}

/**
 * Move a sequence clip one slot towards the head or tail. The record ranges are
 * derived from list order, so this is the whole reorder: no other state moves.
 */
export function moveSequenceClip(
  clips: readonly SequenceClip[],
  id: string,
  delta: -1 | 1,
): SequenceClip[] {
  const index = clips.findIndex((clip) => clip.id === id);
  if (index < 0) return [...clips];
  const target = index + delta;
  if (target < 0 || target >= clips.length) return [...clips];
  const next = [...clips];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return next;
}

/**
 * Playback speeds the band cycles through. FilmCraft stores an arbitrary
 * `TrackItem.speed`; AVE offers the factors `atempo` applies in one stage without
 * changing pitch, which is also what the renderer can guarantee frame-exact.
 */
export const SEQUENCE_SPEEDS = ["0.5", "1", "2"] as const;
export type SequenceSpeed = (typeof SEQUENCE_SPEEDS)[number];

/** Next rung of the speed ladder (0.5× → 1× → 2× → 0.5×). */
export function nextSequenceSpeed(current: string | undefined): string {
  const index = SEQUENCE_SPEEDS.indexOf((current ?? "1") as SequenceSpeed);
  return SEQUENCE_SPEEDS[(index + 1) % SEQUENCE_SPEEDS.length]!;
}

/** A clip's speed as a rational; absent or unreadable means 1×. */
export function sequenceSpeedOf(clip: SequenceClip): Rational {
  const text = (clip.speed ?? "").trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return { num: "1", den: "1" };
  const parsed = parseSeconds(text);
  if (parsed.num === "0") return { num: "1", den: "1" };
  return parsed;
}

/** `0.5×` / `2×` — the label the band shows on a clip. */
export function formatSequenceSpeed(speed: Rational): string {
  const value = rationalToSeconds(speed);
  return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/0+$/, "")}×`;
}

/**
 * The source window a clip asks the daemon to resolve. A 2× clip on a 2 s slot
 * needs 4 s of media, and asking for the record range instead would silently
 * resolve a half-length segment.
 */
export function sequenceSourceRequest(clip: SequenceClip): TimeRange {
  const speed = sequenceSpeedOf(clip);
  return {
    start: clip.range.start,
    duration: multiplyRationally(clip.range.duration, speed),
  };
}

/**
 * Turn the daemon's resolved source window back into the clip's timeline range:
 * the slot is what is left after the media ran out, divided by the speed.
 */
export function sequenceClipFromResolved(clip: SequenceClip, resolved: TimeRange): SequenceClip {
  const speed = sequenceSpeedOf(clip);
  return {
    ...clip,
    range: { start: resolved.start, duration: divideRationally(resolved.duration, speed) },
  };
}

/** The clip-gain ladder the sequence band cycles through, in thousandths of a dB. */
export const SEQUENCE_GAIN_STEPS = ["0", "-6000", "-12000", "-24000"] as const;

/** Next rung of the clip-gain ladder (0 → −6 → −12 → −24 → 0 dB). */
export function nextSequenceGain(current: string | undefined): string {
  const index = SEQUENCE_GAIN_STEPS.indexOf(
    (current ?? "0") as (typeof SEQUENCE_GAIN_STEPS)[number],
  );
  return SEQUENCE_GAIN_STEPS[(index + 1) % SEQUENCE_GAIN_STEPS.length]!;
}

/**
 * Frame grids the band can author, mirroring FilmCraft's "Timebase" list in
 * Sequence Settings (`timebase_rate`): follow the footage, or pin the sequence to
 * a rate every segment is conformed to. The integer rates are the ones whose
 * frame durations are exact in this arithmetic, and a sequence that is nothing
 * but stills needs one of them (a photograph brings no rate of its own).
 */
export interface SequenceFrameRateChoice {
  key: string;
  label: string;
  rate: Rational | null;
}

export const SEQUENCE_FRAME_RATES: readonly SequenceFrameRateChoice[] = [
  { key: "source", label: "跟随素材", rate: null },
  { key: "24", label: "24 fps", rate: { num: "24", den: "1" } },
  { key: "25", label: "25 fps", rate: { num: "25", den: "1" } },
  { key: "30", label: "30 fps", rate: { num: "30", den: "1" } },
  { key: "50", label: "50 fps", rate: { num: "50", den: "1" } },
  { key: "60", label: "60 fps", rate: { num: "60", den: "1" } },
];

/** The authored grid for a ladder key; `null` means "follow the footage". */
export function sequenceRateFor(key: string): Rational | null {
  const choice = SEQUENCE_FRAME_RATES.find((candidate) => candidate.key === key);
  if (!choice) throw new Error(`未知的序列帧率：${key}。`);
  return choice.rate;
}

/** `-6` for −6 dB, `0` for unity — the label the band shows on a clip. */
export function formatGainDb(gainMilli: string | undefined): string {
  const value = Number(gainMilli ?? "0");
  if (!Number.isFinite(value) || value === 0) return "0";
  const db = value / 1000;
  return Number.isInteger(db) ? String(db) : db.toFixed(1);
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) [x, y] = [y, x % y];
  return x || 1n;
}

function reduceRational(num: bigint, den: bigint): Rational {
  if (den === 0n) throw new Error("有理数分母不能为零。");
  const sign = den < 0n ? -1n : 1n;
  const divisor = gcd(num, den);
  return { num: ((num * sign) / divisor).toString(), den: ((den * sign) / divisor).toString() };
}

function subRationally(a: Rational, b: Rational): Rational {
  return reduceRational(
    BigInt(a.num) * BigInt(b.den) - BigInt(b.num) * BigInt(a.den),
    BigInt(a.den) * BigInt(b.den),
  );
}

export function compareRationally(a: Rational, b: Rational): number {
  const left = BigInt(a.num) * BigInt(b.den);
  const right = BigInt(b.num) * BigInt(a.den);
  return left === right ? 0 : left < right ? -1 : 1;
}

function addRationally(a: Rational, b: Rational): Rational {
  return reduceRational(
    BigInt(a.num) * BigInt(b.den) + BigInt(b.num) * BigInt(a.den),
    BigInt(a.den) * BigInt(b.den),
  );
}

function multiplyRationally(a: Rational, b: Rational): Rational {
  return reduceRational(BigInt(a.num) * BigInt(b.num), BigInt(a.den) * BigInt(b.den));
}

function divideRationally(a: Rational, b: Rational): Rational {
  return reduceRational(BigInt(a.num) * BigInt(b.den), BigInt(a.den) * BigInt(b.num));
}

function isPositiveRational(value: Rational): boolean {
  return /^[1-9][0-9]*$/.test(value.num) && /^[1-9][0-9]*$/.test(value.den);
}

function isNonNegativeRational(value: Rational): boolean {
  return /^(0|[1-9][0-9]*)$/.test(value.num) && /^[1-9][0-9]*$/.test(value.den);
}

/** The constant frame rate a clip contributes to the sequence grid, if any. */
export function assetSequenceRate(asset: SourceAsset): Rational | null {
  const video = asset.streams.find((stream) => stream.kind === "video");
  const rate = video?.averageRate;
  if (!rate) return null;
  if (!isPositiveRational(rate)) return null;
  return rate;
}

/**
 * True when the asset is one still picture (`stream.still`, set by the daemon's
 * probe when the file is read by an image demuxer). FilmCraft calls the same
 * thing `MediaKind::Still`. A still has no rate and no length of its own: it is
 * authored onto the sequence grid and runs for the still default duration.
 */
export function isStillAsset(asset: SourceAsset): boolean {
  return asset.streams.some((stream) => stream.kind === "video" && stream.still === true);
}

/**
 * The window a still occupies when it is placed: FilmCraft's still default
 * duration, floored to whole frames of the grid the sequence is on, because the
 * daemon refuses a segment shorter than one frame and wants the range the plan
 * declares to be the range it renders.
 */
export function defaultStillDuration(rate: Rational | null): Rational {
  const seconds: Rational = { num: String(STILL_DEFAULT_SECONDS), den: "1" };
  return rate ? alignDurationToGrid(seconds, rate) : seconds;
}

/** The window a still is placed with: from zero, for the still default duration. */
export function stillClipRange(rate: Rational | null): TimeRange {
  return { start: { num: "0", den: "1" }, duration: defaultStillDuration(rate) };
}

/**
 * Conform a requested duration to whole frames of the sequence grid (floor, at
 * least one frame), the same rule the daemon enforces on a concatenated plan.
 */
export function alignDurationToGrid(duration: Rational, rate: Rational): Rational {
  if (!isPositiveRational(duration)) throw new Error("裁剪时长必须是正有理数。");
  const frames =
    (BigInt(duration.num) * BigInt(rate.num)) / (BigInt(duration.den) * BigInt(rate.den));
  if (frames <= 0n) {
    throw new Error(
      `片段不足一帧：序列帧率 ${rate.num}/${rate.den} 下至少需要一帧时长。`,
    );
  }
  return reduceRational(frames * BigInt(rate.den), BigInt(rate.num));
}

function requireSequenceAsset(project: ProjectSnapshot, clip: SequenceClip): SourceAsset {
  const asset = project.assets.find((candidate) => candidate.assetId === clip.assetId);
  if (!asset) {
    throw new Error(`序列片段「${clip.assetName}」的素材已不在项目中，请移除后重试。`);
  }
  if (!asset.streams.some((stream) => stream.kind === "video")) {
    throw new Error(`序列片段「${clip.assetName}」不包含视频流。`);
  }
  return asset;
}

/**
 * Lay the record-order clips on the sequence frame grid: the first clip's
 * constant rate is the grid, each later clip is conformed to it, and the record
 * ranges tile the timeline from zero without gaps or overlaps.
 */
export function describeSequence(
  project: ProjectSnapshot,
  clips: readonly SequenceClip[],
  authoredRate: Rational | null = null,
): SequenceView {
  if (clips.length === 0) {
    return { rate: null, clips: [], totalSec: 0, totalDuration: { num: "0", den: "1" } };
  }
  if (authoredRate && !isPositiveRational(authoredRate)) {
    throw new Error("序列帧率必须是正有理数。");
  }
  const ids = new Set<string>();
  const clipAssets = clips.map((clip) => requireSequenceAsset(project, clip));
  const holdsStill = clipAssets.some(isStillAsset);
  // The grid is the first clip that brings one: a still cannot, because it has no
  // rate of its own and is authored onto whatever grid it lands on (FilmCraft's
  // sequence `frame_rate` outranks a still the same way). A sequence made only of
  // stills takes the shared still grid, so the band and the renderer loop the
  // picture at the same rate.
  const rated = clipAssets
    .map((asset) => (isStillAsset(asset) ? null : assetSequenceRate(asset)))
    .find((candidate) => candidate !== null);
  // An authored rate outranks the footage: it is the grid the operator chose, and
  // every segment is conformed to it (the renderer re-times with `fps`).
  const rate: Rational | null =
    authoredRate ?? rated ?? (holdsStill ? { ...STILL_ONLY_SEQUENCE_RATE } : null);
  if (clips.length > 1 && !rate) {
    throw new Error("序列里没有带恒定帧率的片段，无法建立序列帧栅格；请先用恒定帧率素材起头。");
  }
  let cursor: Rational = { num: "0", den: "1" };
  const views: SequenceClipView[] = clips.map((clip, index) => {
    if (ids.has(clip.id)) throw new Error(`序列片段 ID 重复：${clip.id}`);
    ids.add(clip.id);
    const asset = clipAssets[index]!;
    const still = isStillAsset(asset);
    if (!still && !isNonNegativeRational(clip.range.start)) {
      throw new Error(`序列片段「${clip.assetName}」的起始时间必须是非负有理数。`);
    }
    if (!isPositiveRational(clip.range.duration)) {
      throw new Error(`序列片段「${clip.assetName}」的时长必须是正有理数。`);
    }
    const gridDuration = rate ? alignDurationToGrid(clip.range.duration, rate) : clip.range.duration;
    const recordRange: TimeRange = { start: cursor, duration: gridDuration };
    cursor = addRationally(cursor, gridDuration);
    // The media this slot consumes: a 2× clip reads twice as much source, and a
    // still has no source time to read at all, so being sped up is meaningless.
    const speed = sequenceSpeedOf(clip);
    if (still && speed.num !== "1") {
      throw new Error(`静帧「${clip.assetName}」没有源时间可变速，请先切成普通片段。`);
    }
    const aligned =
      BigInt(gridDuration.num) * BigInt(clip.range.duration.den) !==
      BigInt(clip.range.duration.num) * BigInt(gridDuration.den);
    const frameCount = rate
      ? (
          (BigInt(gridDuration.num) * BigInt(rate.num)) /
          (BigInt(gridDuration.den) * BigInt(rate.den))
        ).toString()
      : null;
    return {
      clip,
      // A still has no in-point: every segment cut out of it starts at zero and
      // simply holds the same picture for its own length. Everything else reads
      // `duration × speed` of media into its slot.
      sourceRange: {
        start: still ? { num: "0", den: "1" } : clip.range.start,
        duration: multiplyRationally(gridDuration, speed),
      },
      recordRange,
      speed,
      gainMilli: clip.muted ? "0" : clip.gainMilli ?? "0",
      muted: Boolean(clip.muted),
      still,
      frameCount,
      aligned,
    };
  });
  return {
    rate,
    clips: views,
    totalSec: Number(rationalToSeconds(cursor).toFixed(6)),
    totalDuration: cursor,
  };
}

function framesOnGrid(duration: Rational, rate: Rational): bigint {
  return (BigInt(duration.num) * BigInt(rate.num)) / (BigInt(duration.den) * BigInt(rate.den));
}

function durationOfFrames(frames: bigint, rate: Rational): Rational {
  return reduceRational(frames * BigInt(rate.den), BigInt(rate.num));
}

function fadeFields(
  entry: SequenceClipView,
  rate: Rational | null,
): { fadeIn?: Rational; fadeOut?: Rational } {
  const fade = resolveSequenceFade(entry, rate);
  return {
    ...(fade.inSec.num === "0" ? {} : { fadeIn: fade.inSec }),
    ...(fade.outSec.num === "0" ? {} : { fadeOut: fade.outSec }),
  };
}

/**
 * Where each main-track clip starts on the *program* clock: a transition ends on
 * its cut, so every clip after one starts that much earlier. Single source of
 * truth for the caption builder and for the razor.
 */
export function sequenceProgramStarts(
  view: SequenceView,
  transitions: EditPlanDraftV1["transitionOperations"],
): Rational[] {
  const transitionByRight = new Map(transitions.map((tr) => [tr.clipId, tr.duration]));
  const starts: Rational[] = [];
  let shift: Rational = { num: "0", den: "1" };
  view.clips.forEach((entry, index) => {
    starts.push(subRationally(entry.recordRange.start, shift));
    // The cut after this clip is keyed by the right-hand clip (1-based id).
    const cut = transitionByRight.get(`clip-seq-${index + 2}`);
    if (cut) shift = addRationally(shift, cut);
  });
  return starts;
}

/**
 * Cut a caption list at one clip's internal split. FilmCraft's Add Edit only
 * cuts the picture: the cue list is untouched, so a cue that covers the cut keeps
 * covering it from both sides. The band measures a line from its anchor clip's
 * start, so a line that begins inside the right half has to be re-anchored there —
 * otherwise its start would sit past the end of the clip that owns it. A line that
 * begins on the left stays on the left even when its end runs into the right half:
 * it simply keeps drawing across the new cut.
 */
export function divideCaptionLines(
  lines: readonly SequenceCaptionLine[],
  cutSeconds: number,
): { left: SequenceCaptionLine[]; right: SequenceCaptionLine[] } {
  const left: SequenceCaptionLine[] = [];
  const right: SequenceCaptionLine[] = [];
  for (const line of lines) {
    const from = line.fromSec?.trim() ? Number(line.fromSec) : 0;
    if (!Number.isFinite(from) || from < cutSeconds) {
      left.push(line);
      continue;
    }
    const to = line.toSec?.trim() ? Number(line.toSec) : null;
    right.push({
      text: line.text,
      fromSec: secondsToCleanString(from - cutSeconds),
      ...(to !== null && Number.isFinite(to)
        ? { toSec: secondsToCleanString(to - cutSeconds) }
        : {}),
    });
  }
  return { left, right };
}

/**
 * Cut the clip the playhead sits inside, like FilmCraft's Add Edit: the split
 * only happens strictly inside a clip (its edges are already cuts), the picture
 * keeps its source continuity — the right half starts where the left half
 * stopped — the new join is a hard cut, and a fade stays on the outer edge it
 * belonged to rather than being doubled.
 */
export function splitSequenceAt(
  view: SequenceView,
  transitions: EditPlanDraftV1["transitionOperations"],
  atSeconds: number,
): { sequence: SequenceClip[]; index: number; atSeconds: number } | null {
  const rate = view.rate;
  if (!rate || !Number.isFinite(atSeconds)) return null;
  const starts = sequenceProgramStarts(view, transitions);
  for (let index = 0; index < view.clips.length; index += 1) {
    const entry = view.clips[index]!;
    const slotStart = rationalToSeconds(starts[index]!);
    const slotSeconds = rationalToSeconds(entry.recordRange.duration);
    const slotEnd = slotStart + slotSeconds;
    if (!(atSeconds > slotStart && atSeconds < slotEnd)) continue;
    const fps = Number(rate.num) / Number(rate.den);
    const totalFrames = framesOnGrid(entry.recordRange.duration, rate);
    // The nearest frame on the sequence grid (that is the frame the playhead is
    // looking at), and at least one frame on each side.
    const cutFrames = BigInt(Math.round((atSeconds - slotStart) * fps));
    if (cutFrames < 1n || cutFrames >= totalFrames) continue;
    const leftDuration = durationOfFrames(cutFrames, rate);
    const rightDuration = durationOfFrames(totalFrames - cutFrames, rate);
    const sourceStart = entry.clip.range.start;
    // A caption crossing the cut keeps crossing it; a line typed inside the right
    // half moves over with its windows rebased on the new start.
    const divided = divideCaptionLines(
      entry.clip.captions ?? [],
      rationalToSeconds(leftDuration),
    );
    const consumedLeft = multiplyRationally(leftDuration, entry.speed);
    const consumedRight = multiplyRationally(rightDuration, entry.speed);
    const leftStart = entry.clip.reverse
      ? addRationally(sourceStart, consumedRight)
      : sourceStart;
    const rightStart = entry.clip.reverse
      ? sourceStart
      : addRationally(sourceStart, consumedLeft);
    const leftClip: SequenceClip = {
      ...entry.clip,
      id: `${entry.clip.id}-a`,
      range: { start: leftStart, duration: leftDuration },
      // The fade-out belonged to the shot's tail, which is now the right half.
      ...(entry.clip.fadeOut ? { fadeOut: "0" } : {}),
      ...(entry.clip.captions ? { captions: divided.left } : {}),
    };
    const rightClip: SequenceClip = {
      ...entry.clip,
      id: `${entry.clip.id}-b`,
      range: { start: rightStart, duration: rightDuration },
      // The fade-in opened the shot; the middle join is a hard cut.
      ...(entry.clip.fadeIn ? { fadeIn: "0" } : {}),
      transitionIn: false as const,
      ...(entry.clip.captions ? { captions: divided.right } : {}),
    };
    const sequence = [
      ...view.clips.slice(0, index).map((c) => c.clip),
      leftClip,
      rightClip,
      ...view.clips.slice(index + 1).map((c) => c.clip),
    ];
    return {
      sequence,
      index,
      atSeconds: rationalToSeconds(addRationally(starts[index]!, leftDuration)),
    };
  }
  return null;
}

/**
 * The fade pair a clip actually gets: floored to the sequence grid and then
 * clamped so the two never overlap (`fade` in FFmpeg would otherwise freeze the
 * last frame while the audio ramp is still running).
 */
export function resolveSequenceFade(
  entry: SequenceClipView,
  rate: Rational | null,
): { inSec: Rational; outSec: Rational } {
  const zero = { num: "0", den: "1" };
  const frames = rate ? framesOnGrid(entry.recordRange.duration, rate) : 0n;
  if (!rate || frames < 1n) return { inSec: zero, outSec: zero };
  const inFrames = Math.min(
    Number(frames),
    Math.max(0, Number(framesOnGrid(parseSeconds(entry.clip.fadeIn || "0"), rate))),
  );
  const outFrames = Math.min(
    Math.max(0, Number(frames) - inFrames),
    Math.max(0, Number(framesOnGrid(parseSeconds(entry.clip.fadeOut || "0"), rate))),
  );
  return {
    inSec: durationOfFrames(BigInt(inFrames), rate),
    outSec: durationOfFrames(BigInt(outFrames), rate),
  };
}

/** One cut that carries a transition, as the band and the plan both see it. */
export interface SequenceCutTransition {
  /** The incoming clip's index: the cut sits before `clips[index]`. */
  index: number;
  kind: SequenceTransitionKind;
  /** Whole frames the renderer will use, after the half-neighbour clamp. */
  frames: bigint;
  duration: Rational;
  seconds: number;
}

/**
 * Read one cut's typed length as whole frames of the grid. An empty or unreadable
 * field means "follow the band" — the band's own length is already whole frames,
 * so both paths land on the number the summary prints.
 */
export function transitionLengthFrames(
  value: string | undefined,
  bandFrames: bigint,
  rate: Rational | null,
): bigint {
  if (!rate) return 0n;
  if (value === undefined || value.trim() === "") return bandFrames;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return bandFrames;
  return BigInt(Math.floor((seconds * Number(rate.num)) / Number(rate.den)));
}

/**
 * The transitions the band places at the sequence cuts. Each cut keeps its own
 * kind and its own length (FilmCraft's `Transition` carries `duration` per
 * asset), floored to the grid and clamped to half of both neighbours so a
 * transition can never swallow a segment. This is the single place that decision
 * is made, so the summary, the overlay window and the submitted plan cannot
 * disagree.
 */
export function planSequenceCuts(
  clips: readonly SequenceClipView[],
  rate: Rational | null,
  kind: SequenceTransitionKind,
  bandFrames: bigint,
): SequenceCutTransition[] {
  if (!rate) return [];
  const cuts: SequenceCutTransition[] = [];
  for (let index = 1; index < clips.length; index += 1) {
    const left = clips[index - 1]!;
    const right = clips[index]!;
    // The join's own kind wins: `false` keeps it a hard cut, a kind overrides the
    // band's choice for this cut only.
    const cutKind = right.clip.transitionIn === undefined ? kind : right.clip.transitionIn;
    if (cutKind === false) continue;
    const requested = transitionLengthFrames(right.clip.transitionLength, bandFrames, rate);
    const limit = framesOnGrid(left.recordRange.duration, rate) / 2n;
    const rightLimit = framesOnGrid(right.recordRange.duration, rate) / 2n;
    const frames = [requested, limit, rightLimit].reduce((a, b) => (a < b ? a : b));
    const duration = durationOfFrames(frames, rate);
    cuts.push({ index, kind: cutKind, frames, duration, seconds: Number(rationalToSeconds(duration)) });
  }
  return cuts;
}

/**
 * The transitions the preview profile can author at the sequence cuts: the
 * transition ends on the cut (xfade offset = left length − duration), so the
 * program duration shrinks by one transition length per cut, and the kind only
 * changes the pixels (blend vs dip through black).
 */
function sequenceTransitions(
  project: ProjectSnapshot,
  view: SequenceView,
  kind: SequenceTransitionKind,
  crossfade: Rational,
  audioCurve?: "constantGain" | "constantPower",
): EditPlanDraftV1["transitionOperations"] {
  const label = SEQUENCE_TRANSITION_LABEL[kind];
  if (!view.rate) throw new Error(`序列帧栅格未建立，无法放置${label}。`);
  if (!isPositiveRational(crossfade)) throw new Error(`${label}时长必须是正有理数。`);
  const rate = view.rate;
  const audioChannels = new Set<number>();
  for (const entry of view.clips) {
    // A still carries neither a rate of its own (it is already authored onto this
    // grid) nor sound (the mix pads it with silence), so it never blocks a
    // transition: a slow dissolve out of a photograph is the usual case.
    if (entry.still) continue;
    const asset = project.assets.find((candidate) => candidate.assetId === entry.clip.assetId)!;
    const video = asset.streams.find((stream) => stream.kind === "video");
    if (!video?.averageRate || video.averageRate.num !== rate.num || video.averageRate.den !== rate.den) {
      throw new Error(`${label}要求所有片段同帧率：序列中的混合帧率素材只能硬切。`);
    }
    const audio = asset.streams.filter((stream) => stream.kind === "audio");
    if (audio.length !== 1) {
      throw new Error(`${label}要求每段恰好一条音频流：「${entry.clip.assetName}」不满足。`);
    }
    audioChannels.add(audio[0]!.channels ?? 0);
  }
  if (audioChannels.size > 1) {
    throw new Error(`${label}要求所有片段声道数一致，请统一素材后再试。`);
  }
  const transitions: EditPlanDraftV1["transitionOperations"] = [];
  for (const cut of planSequenceCuts(view.clips, rate, kind, framesOnGrid(crossfade, rate))) {
    const { index, kind: cutKind, frames } = cut;
    const left = view.clips[index - 1]!;
    const right = view.clips[index]!;
    // FilmCraft refuses a transition with less than one frame of room at the cut
    // instead of silently dropping it; a dropped operation would still cost a full
    // render and only be visible as a missing dissolve afterwards.
    if (frames <= 0n) {
      throw new Error(
        `${SEQUENCE_TRANSITION_LABEL[cutKind]}至少要一整帧，但「${left.clip.assetName}」与「${right.clip.assetName}」之间的剪辑点余量不足一帧。`,
      );
    }
    transitions.push({
      opId: `tr-seq-${index}`,
      order: String(index),
      trackId: "v1",
      clipId: `clip-seq-${index + 1}`,
      leftClipId: `clip-seq-${index}`,
      rightClipId: `clip-seq-${index + 1}`,
      kind: cutKind,
      duration: cut.duration,
      // Only the equal-power curve is a deviation worth writing: the linear one is
      // what an absent field already means, so every earlier plan keeps its bytes.
      ...(audioCurve === "constantPower" ? { audioCurve } : {}),
    });
  }
  return transitions;
}

/**
 * The frame the main track renders at: the first clip's video, cropped to its
 * authored aspect and swapped for a quarter turn. This mirrors
 * `segmentGeometry()` in the daemon, which is the space the overlay is
 * composited in (before any delivery scaling), so a corner offset computed here
 * lands where it looks like it should.
 */
export function sequenceFrameSize(
  project: ProjectSnapshot,
  view: SequenceView,
): { width: number; height: number } | null {
  const first = view.clips[0];
  if (!first) return null;
  const asset = requireSequenceAsset(project, first.clip);
  const video = asset.streams.find((stream) => stream.kind === "video")!;
  let width = video.width ?? 0;
  let height = video.height ?? 0;
  if (!width || !height) return null;
  const aspect = first.clip.framing?.aspect ?? "source";
  if (aspect !== "source") {
    const box = centeredAspectCrop(aspect, { width, height });
    width = box.width;
    height = box.height;
  }
  const rotation = first.clip.framing?.rotation ?? "0";
  if (rotation === "90" || rotation === "270") {
    const swap = width;
    width = height;
    height = swap;
  }
  return { width, height };
}

/**
 * The overlay clip as a second video track (`v2`): one trim carrying the corner
 * offsets plus one transform carrying the size, both dense from program zero
 * because the graphics API composites the overlay track from its own start.
 * The renderer fits the pair with `overlay=x:y:eof_action=pass`, so the main
 * track keeps its duration and the overlay simply ends.
 */
function sequenceOverlayOperations(
  project: ProjectSnapshot,
  view: SequenceView,
  overlay: SequenceOverlay,
  programDuration: Rational,
): { trim: EditPlanDraftV1["trimOperations"][number]; transform: EditPlanDraftV1["transformOperations"][number] } {
  const asset = requireSequenceAsset(project, overlay.clip);
  const video = asset.streams.find((stream) => stream.kind === "video")!;
  const frame = sequenceFrameSize(project, view);
  if (!frame) throw new Error("画中画需要在主轨上至少有一个垫底片段。");
  const sourceWidth = video.width ?? 0;
  const sourceHeight = video.height ?? 0;
  if (!sourceWidth || !sourceHeight) {
    throw new Error(`画中画素材「${overlay.clip.assetName}」缺少画面尺寸。`);
  }
  const rate = view.rate;
  const requestedFrames = rate
    ? framesOnGrid(overlay.clip.range.duration, rate)
    : 0n;
  if (!rate || requestedFrames < 1n) {
    throw new Error("画中画至少要一整帧，且需要已知的序列帧栅格。");
  }
  // The overlay cannot outlast the program it sits on; `overlay=...:eof_action=pass`
  // would stop it at the main track's end anyway, so state that in the plan.
  const programFrames = framesOnGrid(programDuration, rate);
  const frames = requestedFrames > programFrames ? programFrames : requestedFrames;
  const duration = durationOfFrames(frames, rate);
  // When the overlay appears (FilmCraft's `TrackItem.start` for the upper
  // track): floored to the grid, then backed off so the clip still fits.
  const requestedStart = framesOnGrid(parseSeconds(overlay.start || "0"), rate);
  const latestStart = programFrames > frames ? programFrames - frames : 0n;
  const startFrames = requestedStart > latestStart ? latestStart : requestedStart;
  const start = durationOfFrames(startFrames, rate);

  const width = Math.max(2, evenFloor((frame.width * overlay.sizePercent) / 100));
  const height = Math.max(2, evenFloor((width * sourceHeight) / sourceWidth));
  // A 2.5% margin, floored to even pixels: `overlay` offsets land on the luma
  // grid, so an odd offset would shift chroma by half a pixel.
  const margin = Math.max(0, evenFloor(frame.width / 40));
  const right = Math.max(0, frame.width - width - margin);
  const bottom = Math.max(0, frame.height - height - margin);
  const x = overlay.corner === "tl" || overlay.corner === "bl" ? margin : right;
  const y = overlay.corner === "tl" || overlay.corner === "tr" ? margin : bottom;

  const source = {
    assetId: asset.assetId,
    assetContentHash: asset.original.sha256,
    streamUid: video.streamUid,
    probeRevision: "1",
  };
  const sourceRange = { start: overlay.clip.range.start, duration };
  const recordRange = { start, duration };
  // Fades are snapped to the grid and made to fit the overlay itself: an alpha
  // ramp longer than the card would freeze the first or last frame of the fade.
  const inFrames = Math.min(
    Number(frames),
    Math.max(0, Number(framesOnGrid(parseSeconds(overlay.fadeIn || "0"), rate))),
  );
  const outFrames = Math.min(
    Number(frames) - inFrames,
    Math.max(0, Number(framesOnGrid(parseSeconds(overlay.fadeOut || "0"), rate))),
  );
  const overlayFade = {
    ...(inFrames > 0 ? { fadeIn: durationOfFrames(BigInt(inFrames), rate) } : {}),
    ...(outFrames > 0 ? { fadeOut: durationOfFrames(BigInt(outFrames), rate) } : {}),
  };
  return {
    trim: {
      opId: "trim-overlay-1",
      order: "1",
      trackId: "v2",
      clipId: "clip-overlay-1",
      source,
      sourceRange,
      recordRange,
      overlayX: String(x),
      overlayY: String(y),
      ...overlayFade,
    },
    transform: {
      opId: "transform-overlay-1",
      order: "1",
      trackId: "v2",
      clipId: "clip-overlay-1",
      source,
      sourceRange,
      recordRange,
      crop: { x: "0", y: "0", width: "0", height: "0" },
      scale: { width: String(width), height: String(height) },
      rotationDegrees: "0",
    },
  };
}

const evenFloor = (value: number): number => Math.floor(value / 2) * 2;

/**
 * The widest centred box with the requested aspect inside the source frame,
 * floored to even pixels: the 4:2:0 encoder needs even dimensions and the daemon
 * refuses odd crops outright.
 */
export function centeredAspectCrop(
  aspect: Exclude<SequenceFrameAspect, "source">,
  frame: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const ratio = ASPECT_RATIO[aspect];
  const width = evenFloor(frame.width);
  const height = evenFloor(frame.height);
  let cropW: number;
  let cropH: number;
  if (width / height > ratio) {
    cropH = height;
    cropW = evenFloor(cropH * ratio);
  } else {
    cropW = width;
    cropH = evenFloor(cropW / ratio);
  }
  cropW = Math.min(cropW, width);
  cropH = Math.min(cropH, height);
  return {
    x: Math.floor((frame.width - cropW) / 2),
    y: Math.floor((frame.height - cropH) / 2),
    width: cropW,
    height: cropH,
  };
}

/**
 * One transform per framed clip. The renderer crops, then scales, then rotates,
 * so the box is expressed in source pixels of this clip.
 */
function sequenceTransformOperations(
  project: ProjectSnapshot,
  view: SequenceView,
): EditPlanDraftV1["transformOperations"] {
  const operations: EditPlanDraftV1["transformOperations"] = [];
  view.clips.forEach((entry, index) => {
    const aspect = entry.clip.framing?.aspect ?? "source";
    const rotation = entry.clip.framing?.rotation ?? "0";
    if (aspect === "source" && rotation === "0") return;
    const asset = requireSequenceAsset(project, entry.clip);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const width = video.width ?? 0;
    const height = video.height ?? 0;
    if (!width || !height) {
      throw new Error(`片段「${entry.clip.assetName}」缺少画面尺寸，无法套用画幅。`);
    }
    const box =
      aspect === "source" ? null : centeredAspectCrop(aspect, { width, height });
    // A source that already has the requested aspect needs no crop at all; the
    // rotation alone is the whole transform.
    const crop =
      box && (box.width !== width || box.height !== height || box.x !== 0 || box.y !== 0)
        ? box
        : { x: 0, y: 0, width: 0, height: 0 };
    operations.push({
      opId: `transform-seq-${index + 1}`,
      order: String(index + 1),
      trackId: "v1",
      clipId: `clip-seq-${index + 1}`,
      source: {
        assetId: asset.assetId,
        assetContentHash: asset.original.sha256,
        streamUid: video.streamUid,
        probeRevision: "1",
      },
      sourceRange: entry.sourceRange,
      recordRange: entry.recordRange,
      crop: {
        x: String(crop.x),
        y: String(crop.y),
        width: String(crop.width),
        height: String(crop.height),
      },
      // `0` on both sides is the "no scale" sentinel the daemon accepts.
      scale: { width: "0", height: "0" },
      rotationDegrees: rotation,
    });
  });
  return operations;
}

/**
 * One audio operation per clip that changes the program audio: clip gain in dB
 * (FilmCraft `TrackItem.gain_db`) or mute. Ranges must equal the clip's own
 * ranges, because the preview profile applies gain to the already-trimmed
 * segment instead of retiming it.
 */
function sequenceAudioOperations(
  project: ProjectSnapshot,
  view: SequenceView,
): EditPlanDraftV1["audioOperations"] {
  const operations: EditPlanDraftV1["audioOperations"] = [];
  view.clips.forEach((entry, index) => {
    // A still has no sound to gain or fade; its picture fade already rides on the
    // trim operation, so there is nothing to author on the audio track.
    if (entry.still) return;
    const fade = resolveSequenceFade(entry, view.rate);
    const faded = fade.inSec.num !== "0" || fade.outSec.num !== "0";
    const changed = entry.muted || (entry.gainMilli !== "0" && entry.gainMilli !== "");
    if (!changed && !faded) return;
    const gainMilli = entry.muted ? "0" : entry.gainMilli;
    if (!/^-?(0|[1-9][0-9]*)$/.test(gainMilli)) {
      throw new Error(`片段增益「${gainMilli}」必须是整数毫分贝。`);
    }
    if (Math.abs(Number(gainMilli)) > 60_000) {
      throw new Error("片段增益不能超过 ±60 dB。");
    }
    const asset = requireSequenceAsset(project, entry.clip);
    const audio = asset.streams.filter((stream) => stream.kind === "audio");
    if (audio.length === 0 && !changed) {
      // A silent clip has nothing to fade: the picture fade still lands in the
      // trim operation, so this is not an error.
      return;
    }
    if (audio.length !== 1) {
      throw new Error(
        `片段「${entry.clip.assetName}」需要恰好一条音频流才能应用增益或静音。`,
      );
    }
    operations.push({
      opId: `audio-seq-${index + 1}`,
      order: String(index + 1),
      trackId: "v1",
      clipId: `clip-seq-${index + 1}`,
      source: {
        assetId: asset.assetId,
        assetContentHash: asset.original.sha256,
        streamUid: audio[0]!.streamUid,
        probeRevision: "1",
      },
      sourceRange: entry.sourceRange,
      recordRange: entry.recordRange,
      gainMilli,
      mute: entry.muted,
      ...fadeFields(entry, view.rate),
    });
  });
  return operations;
}

/** How many lines one clip may carry, so one shot cannot flood the 64-cue plan. */
export const MAX_SEQUENCE_CAPTION_LINES = 8;

/** The lines of a clip that would actually become cues (blank text is dropped). */
export function sequenceCaptionLines(clip: SequenceClip): SequenceCaptionLine[] {
  return (clip.captions ?? []).filter((line) => line.text.trim());
}

/** Cue count the caption row reports in its summary line. */
export function countSequenceCaptions(clips: readonly SequenceClip[]): number {
  return clips.reduce((sum, clip) => sum + sequenceCaptionLines(clip).length, 0);
}

/**
 * Captions follow the rendered program. FilmCraft's cue list is independent of
 * clip boundaries, so a line is a span of its own inside its anchor clip rather
 * than the clip's whole slot: two lines can share one shot, and a line whose end
 * runs past the clip keeps drawing across the following cut. Crossfades end on
 * the cut, so every clip after a transition starts that much earlier in the
 * program than in the plan's record timeline: cue ranges are therefore derived
 * from program time, never copied from `recordRange`.
 */
function sequenceCaptionOperations(
  view: SequenceView,
  transitions: EditPlanDraftV1["transitionOperations"],
  settings: SequenceCaptionSettings,
): EditPlanDraftV1["subtitleOperations"] {
  // The sidecar is styled by the player, so a style is only ever attached to
  // burned-in cues; the plan schema refuses the combination outright.
  const style = settings.mode === "burn-in" ? settings.style : undefined;
  const starts = sequenceProgramStarts(view, transitions);
  let total: Rational = { num: "0", den: "1" };
  view.clips.forEach((entry) => {
    total = addRationally(total, entry.recordRange.duration);
  });
  for (const tr of transitions) {
    total = subRationally(total, tr.duration);
  }
  const zero: Rational = { num: "0", den: "1" };
  // Ranges are validated in place, then sorted on the program clock: FilmCraft's
  // `CaptionTrack::check` requires cue order and no overlap, so a line that runs
  // into the next one has to be refused here rather than in the renderer.
  const placed: Array<{
    where: string;
    clipIndex: number;
    start: Rational;
    duration: Rational;
    text: string;
  }> = [];
  view.clips.forEach((entry, index) => {
    const lines = sequenceCaptionLines(entry.clip);
    if (lines.length === 0) return;
    const start = starts[index]!;
    // This clip's own slot on the program clock: the next cut (not the next
    // record start) because a crossfade has already pulled the next clip early.
    const slotEnd = index + 1 < view.clips.length ? starts[index + 1]! : total;
    const slot = subRationally(slotEnd, start);
    // The furthest a line may reach: the end of the program. Anything past it
    // would be refused by the domain, so it is clamped here with the same
    // meaning ("draw until there is no more picture").
    const reach = subRationally(total, start);
    if (compareRationally(slot, zero) <= 0) return;
    lines.forEach((line, lineIndex) => {
      const where = `第 ${index + 1} 段第 ${lineIndex + 1} 句`;
      const readSec = (value: string, field: string): Rational => {
        try {
          return parseSeconds(value);
        } catch {
          throw new Error(`${where}的${field}请填非负秒数，可以使用小数。`);
        }
      };
      const from = line.fromSec?.trim() ? readSec(line.fromSec, "起点") : zero;
      if (compareRationally(from, slot) > 0) {
        throw new Error(`${where}的起点超出了本段时长（${rangeSeconds(slot)} 秒）。`);
      }
      const to = line.toSec?.trim() ? readSec(line.toSec, "终点") : slot;
      if (compareRationally(to, from) <= 0) {
        throw new Error(`${where}的终点必须晚于起点。`);
      }
      if (compareRationally(to, reach) > 0) {
        throw new Error(`${where}的终点超出了成片结尾。`);
      }
      placed.push({
        where,
        clipIndex: index,
        start: addRationally(start, from),
        duration: subRationally(to, from),
        text: line.text.trim(),
      });
    });
  });
  const timelineOrder = placed
    .map((cue, index) => ({ cue, index }))
    .sort((left, right) => {
      const byStart = compareRationally(left.cue.start, right.cue.start);
      return byStart !== 0 ? byStart : left.index - right.index;
    })
    .map((entry) => entry.cue);
  timelineOrder.forEach((cue, index) => {
    const previous = timelineOrder[index - 1];
    if (!previous) return;
    const previousEnd = addRationally(previous.start, previous.duration);
    if (compareRationally(cue.start, previousEnd) < 0) {
      throw new Error(
        `${cue.where}与${previous.where}在成片里重叠了：字幕不能同时显示两句。`,
      );
    }
  });
  return timelineOrder.map((cue, index) => ({
    opId: `caption-seq-${index + 1}`,
    order: String(index + 1),
    trackId: "v1",
    clipId: `clip-seq-${cue.clipIndex + 1}`,
    cueId: `cue-seq-${index + 1}`,
    range: { start: cue.start, duration: cue.duration },
    text: cue.text,
    mode: settings.mode,
    ...(style ? { style } : {}),
  }));
}

/**
 * Build the multi-clip concatenation plan the workbench submits. Segments are
 * ordered, frame-aligned on the sequence grid and tiled from zero so the
 * approved record ranges equal the rendered timeline; an optional transition is
 * placed at every cut (clamped to half of each neighbour), captions follow the
 * dissolved program clock, clip gain/mute rides along as one audio operation per
 * changed clip, and the A1 strip becomes one operation on the mixed program.
 */
export function buildSequenceDraft(
  project: ProjectSnapshot,
  clips: readonly SequenceClip[],
  intent: string,
  options: SequenceDraftOptions = {},
): EditPlanDraftV1 {
  if (clips.length === 0) throw new Error("序列至少需要一个片段。");
  const view = describeSequence(project, clips, options.rate ?? null);
  // A hold freezes one frame; a reversed or re-timed segment would leave the plan
  // saying two different things about which picture it shows, and a still has no
  // motion to freeze in the first place.
  view.clips.forEach((entry, index) => {
    if (!entry.clip.hold) return;
    if (entry.still) throw new Error(`第 ${index + 1} 段是静帧，本身就是定格的一帧。`);
    if (entry.clip.reverse) throw new Error(`第 ${index + 1} 段在倒放，不能再定格。`);
    if (entry.speed.num !== "1" || entry.speed.den !== "1") {
      throw new Error(`第 ${index + 1} 段在变速，不能再定格。`);
    }
  });
  // One shot may carry several lines, but the plan caps cues at 64 and a strip of
  // dozens of inputs is unreadable: the band's own ceiling is what it draws.
  view.clips.forEach((entry, index) => {
    const lines = entry.clip.captions ?? [];
    if (lines.length > MAX_SEQUENCE_CAPTION_LINES) {
      throw new Error(
        `第 ${index + 1} 段写了 ${lines.length} 句字幕，一段最多 ${MAX_SEQUENCE_CAPTION_LINES} 句。`,
      );
    }
  });
  const transition = options.transition ?? null;
  const transitionOperations = transition
    ? sequenceTransitions(
        project,
        view,
        transition.kind,
        transition.duration,
        transition.audioCurve,
      )
    : [];
  const audioTrackOperations = sequenceAudioTrackOperations(options.audioTrack) ?? [];
  // FilmCraft's `keyframe_distance` counts frames of the *delivered* stream, so a
  // 25 fps edit shipped at 30 fps keeps the same wall-clock spacing.
  // All-intra keys every frame, so an authored interval has nothing left to
  // space: say so here rather than letting one of the two win silently (the
  // daemon refuses the pair too, this is the earlier, kinder error).
  if (options.intraOnly && options.keyframeSeconds) {
    throw new Error("全帧内交付每帧都是关键帧，不能再设关键帧间隔。");
  }
  const keyframeRate = options.deliveryRate ?? view.rate ?? null;
  const keyframeFrames =
    options.keyframeSeconds && options.keyframeSeconds > 0 && options.media !== "audio"
      ? (() => {
          if (!keyframeRate) {
            throw new Error(
              "关键帧间隔需要已知的交付帧率：先把序列钉在固定帧率上，或先选一个交付速率。",
            );
          }
          const fps = Number(keyframeRate.num) / Number(keyframeRate.den);
          return Math.max(1, Math.round(options.keyframeSeconds! * fps));
        })()
      : null;
  // The overlay sits on the dissolved program, so its window is bounded by what
  // the transitions leave behind, not by the sum of the record ranges.
  const programDuration = transitionOperations.reduce(
    (acc, operation) => subRationally(acc, operation.duration),
    view.totalDuration,
  );
  const overlay = options.overlay
    ? sequenceOverlayOperations(project, view, options.overlay, programDuration)
    : null;
  return {
    schemaVersion: "video.edit-plan/v1",
    projectId: project.projectId,
    baseTimelineRevision: project.revision,
    baseAssetManifestHash: project.baseAssetManifestHash,
    preferredDeterministicBackendId: "ffmpeg",
    intent: intent.trim() || "工作台多片段串联序列",
    ...(options.outputFrame ? { outputFrame: options.outputFrame } : {}),
    // Only an authored choice reaches the plan: `scaleToFit` is the daemon's own
    // default, so leaving it out keeps every earlier plan byte-identical.
    ...(options.outputFrame && options.scaling && options.scaling !== "scaleToFit"
      ? { outputScaling: options.scaling }
      : {}),
    ...(options.quality ? { outputQuality: options.quality } : {}),
    // FilmCraft's `LoudnessNormalization.target_lufs`: the deliverable is brought to
    // this integrated loudness after it is rendered, never the preview.
    ...(options.loudness ? { outputLufs: options.loudness } : {}),
    // FilmCraft's `ExportSettings.caption_sidecar`: the cue list leaves as a file.
    ...(options.captionSidecar ? { outputCaptionSidecar: options.captionSidecar } : {}),
    // FilmCraft's `keyframe_distance` is counted in frames of the delivered stream,
    // so the authored seconds are converted at the delivery rate (not the grid).
    ...(keyframeFrames ? { outputKeyframeDistance: String(keyframeFrames) } : {}),
    // FilmCraft's `h264_level`: what the file declares; a level below the
    // delivery's own geometry is raised by the daemon and recorded as such.
    ...(options.h264Level && options.media !== "audio"
      ? { outputH264Level: String(options.h264Level) }
      : {}),
    // FilmCraft's `pixel_aspect`: what shape the player is told to draw the
    // delivered samples in; absent means square, which is every earlier plan.
    ...(options.pixelAspect && options.media !== "audio"
      ? { outputPixelAspect: options.pixelAspect }
      : {}),
    // FilmCraft's `h264_intra_only`: every frame an IDR, for a file that can be
    // cut anywhere; a sound-only delivery has no frames to key.
    ...(options.intraOnly && options.media !== "audio" ? { outputIntraOnly: true } : {}),
    // FilmCraft's `max_bitrate_kbps`: a ceiling, not a target, and only for a
    // delivery that has a picture to spend it on.
    ...(options.maxBitrateKbps && options.media !== "audio"
      ? { outputMaxBitrateKbps: String(options.maxBitrateKbps) }
      : {}),
    // FilmCraft's `include_audio`: only a silent delivery writes the field, so every
    // earlier plan keeps the stream it always had.
    ...(options.audio === false ? { includeAudio: false } : {}),
    // FilmCraft's `AudioSettings.channels`: how many channels the file carries. A
    // silent delivery has no sound to fold, so the fold is only authored when the
    // stream exists.
    ...(options.channels && options.audio !== false
      ? { outputAudioChannels: options.channels }
      : {}),
    // FilmCraft keeps the delivery rate next to the export range: it describes the
    // file, not the edit, so it only rides along when the operator picked one.
    ...(options.deliveryRate ? { outputRate: options.deliveryRate } : {}),
    // FilmCraft's `Format::is_audio_only()`: the delivered file is sound only.
    ...(options.media === "audio" ? { outputMedia: "audio" as const } : {}),
    // Carried only when the operator pinned one: the daemon then holds the program
    // to that grid instead of deriving it from the first clip.
    ...(options.rate ? { sequenceRate: options.rate } : {}),
    // Absent means "the whole program", exactly like FilmCraft's export range.
    ...(options.range ? { outputRange: options.range } : {}),
    trimOperations: [
      ...view.clips.map((entry, index) => {
      const asset = requireSequenceAsset(project, entry.clip);
      const video = asset.streams.find((stream) => stream.kind === "video")!;
      return {
        opId: `trim-seq-${index + 1}`,
        order: String(index + 1),
        trackId: "v1",
        clipId: `clip-seq-${index + 1}`,
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        },
        sourceRange: entry.sourceRange,
        recordRange: entry.recordRange,
        // 1× is the default and stays absent, like every other authored knob.
        ...(entry.speed.num === "1" && entry.speed.den === "1" ? {} : { speed: entry.speed }),
        ...(entry.clip.reverse ? { reverse: true } : {}),
        // The hold is the clip's first source frame, so it is derived, never typed:
        // FilmCraft's "hold on: in" is the same choice made from the playhead.
        ...(entry.clip.hold ? { frameHold: entry.sourceRange.start } : {}),
        ...fadeFields(entry, view.rate),
        };
      }),
      ...(overlay ? [overlay.trim] : []),
    ],
    transformOperations: [
      ...sequenceTransformOperations(project, view),
      ...(overlay ? [overlay.transform] : []),
    ],
    audioOperations: sequenceAudioOperations(project, view),
    ...(audioTrackOperations?.length ? { audioTrackOperations } : {}),
    transitionOperations,
    subtitleOperations: options.captions
      ? sequenceCaptionOperations(view, transitionOperations, options.captions)
      : [],
    generationRequests: [],
    qaRequirements: [],
    externalDestinations: [],
    maxCostMicros: "0",
  };
}

/** Job states the daemon is still working through (matches the dock's set). */
const DELIVERY_ACTIVE_STATES = new Set([
  "queued",
  "analyzing",
  "rendering_preview",
  "rendering_final",
  "validating",
  "pausing",
  "paused",
]);

export type DeliveryStepState =
  | "idle"
  | "awaiting_approval"
  | "rendering"
  | "awaiting_review"
  | "awaiting_delivery"
  | "ready"
  | "rejected"
  | "failed";

export interface DeliveryStep {
  purpose: "preview" | "final" | "export";
  label: string;
  state: DeliveryStepState;
  detail: string;
}

export interface DeliveryState {
  steps: DeliveryStep[];
  /** The completed export job, once there is one to save. */
  exportJob?: JobSnapshot;
}

const DELIVERY_LABEL: Record<DeliveryStep["purpose"], string> = {
  preview: "预览",
  final: "成片",
  export: "导出",
};

const DELIVERY_DETAIL: Record<DeliveryStepState, string> = {
  idle: "待提交",
  awaiting_approval: "待审批",
  rendering: "渲染中",
  awaiting_review: "待审片",
  awaiting_delivery: "待交付审批",
  ready: "已就绪",
  rejected: "已拒绝",
  failed: "失败",
};

/**
 * Follow the latest preview request through review and export. Each review
 * approval refers to the candidate job that opened it.
 */
export function describeDelivery(snapshot: Pick<ProjectSnapshot, "approvals" | "jobs">): DeliveryState {
  const steps: DeliveryStep[] = [];
  let exportJob: JobSnapshot | undefined;
  const approvals = [...snapshot.approvals].reverse();
  const jobs = [...snapshot.jobs].reverse();
  const jobFor = (approval: ApprovalRequest | undefined) =>
    approval && jobs.find((job) => job.approvalId === approval.approvalId);
  const nextApproval = (purpose: "final" | "export", previous: ApprovalRequest | undefined) => {
    const job = jobFor(previous);
    return approvals.find((approval) =>
      approval.purpose === purpose &&
      (!previous || (
        job &&
        approval.planHash === previous.planHash &&
        approval.subjectId === job.jobId
      )),
    );
  };
  const preview = approvals.find((approval) => approval.purpose === "preview");
  // A bounded snapshot can omit the earlier approvals of an in-flight chain.
  const final = nextApproval("final", preview);
  const delivery = preview && !final ? undefined : nextApproval("export", final);
  const chain = [
    { purpose: "preview", approval: preview, next: final },
    { purpose: "final", approval: final, next: delivery },
    { purpose: "export", approval: delivery, next: undefined },
  ] as const;
  for (const { purpose, approval, next } of chain) {
    const job = jobFor(approval);
    // A gate is passed once the next one is *decided*: the daemon opens the
    // `final` approval as soon as a preview finishes, so the existence of the
    // next approval only means "reviewable", not "reviewed". A preview job also
    // stays at `awaiting_review` forever, which must not read as "still waiting
    // on the operator" after they went on to approve delivery.
    const nextDecided = next?.status === "approved";
    let state: DeliveryStepState = "idle";
    if (approval?.status === "rejected") state = "rejected";
    else if (job && DELIVERY_ACTIVE_STATES.has(job.state)) state = "rendering";
    else if (job?.state === "failed") state = "failed";
    else if (job?.state === "completed") state = "ready";
    else if (job?.state === "awaiting_review") state = nextDecided ? "ready" : "awaiting_review";
    else if (job?.state === "awaiting_delivery_approval") {
      state = nextDecided ? "ready" : "awaiting_delivery";
    } else if (approval?.status === "pending") state = "awaiting_approval";
    if (purpose === "export" && job?.state === "completed") exportJob = job;
    steps.push({
      purpose,
      label: DELIVERY_LABEL[purpose],
      state,
      detail: DELIVERY_DETAIL[state],
    });
  }
  return { steps, ...(exportJob ? { exportJob } : {}) };
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
