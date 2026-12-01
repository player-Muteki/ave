import React, { useCallback, useMemo, useRef, useState } from "react";
import type {
  AssetMetadata,
  ObjectEditWorkflow,
  Rational,
  SceneCuts,
  SourceAsset,
  WaveformSummary,
} from "@ave/contracts";
import { snapToTargets } from "../keyboard-scope.js";
import {
  OVERLAY_CORNER_LABEL,
  SEQUENCE_ASPECT_LABEL,
  SEQUENCE_OUTPUT_FRAMES,
  SEQUENCE_OUTPUT_SCALINGS,
  SEQUENCE_DELIVERY_RATES,
  SEQUENCE_OUTPUT_MEDIA,
  SEQUENCE_FRAME_RATES,
  SEQUENCE_CAPTION_SIDECARS,
  SEQUENCE_KEYFRAME_CHOICES,
  SEQUENCE_BITRATE_CAPS,
  SEQUENCE_AUDIO_CURVES,
  SEQUENCE_AUDIO_CHANNELS,
  SEQUENCE_PIXEL_ASPECTS,
  SEQUENCE_H264_LEVELS,
  SEQUENCE_OUTPUT_LOUDNESS,
  SEQUENCE_OUTPUT_QUALITIES,
  SEQUENCE_TRANSITION_LABEL,
  clampTrimWindow,
  describeAssetMeta,
  dissolvedProgramSeconds,
  floorToSequenceFrames,
  formatGainDb,
  formatSequenceSpeed,
  formatTimecode,
  MAX_TRANSITION_SECONDS,
  MIN_TRANSITION_SECONDS,
  countSequenceCaptions,
  planSequenceCuts,
  rangeSeconds,
  rationalToSeconds,
  transitionLengthFrames,
  resolveSequenceFade,
  secondsToCleanString,
  slideTrimWindow,
  type RenderBarState,
  type SequenceCaptionLine,
  type SequenceCaptionMode,
  type SequenceCaptionStyle,
  type SequenceClip,
  type SequenceClipView,
  type SequenceFrameAspect,
  type SequenceOverlay,
  type SequenceTransitionKind,
} from "../workbench-state.js";

export interface TimelineMarker {
  id: string;
  sec: number;
  label: string;
}

interface TimelineDeckProps {
  height: number;
  focused: boolean;
  onFocus: () => void;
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
  renderBarState: RenderBarState;
  zoom: number;
  onZoomChange: (next: number) => void;
  snapEnabled: boolean;
  onToggleSnap: () => void;
  markers: TimelineMarker[];
  onAddMarker: () => void;
  v1Visible: boolean;
  /** FilmCraft's `Track.locked`: the band's edits are refused while it is on. */
  v1Locked: boolean;
  a1Muted: boolean;
  a1Solo: boolean;
  /** A1 fader position in thousandths of a dB, applied to the mixed program. */
  a1GainMilli: string;
  onToggleV1Visible: () => void;
  onToggleV1Locked: () => void;
  onToggleA1Muted: () => void;
  onToggleA1Solo: () => void;
  onCycleA1Gain: () => void;
  onSelectObjectTrack: () => void;
  onAnalyzeWaveform: () => void;
  onAnalyzeCuts: () => void;
  analyzingMedia: boolean;
  /** Record-order clips of the main-track concatenation, already frame-aligned. */
  sequence: SequenceClipView[];
  sequenceRate: { num: string; den: string } | null;
  sequenceTotalSec: number;
  sequenceError: string;
  sequenceBusy: boolean;
  onAppendSequenceClip: () => void;
  onRemoveSequenceClip: (id: string) => void;
  onClearSequence: () => void;
  onSubmitSequence: () => void;
  onEstimateSequence: () => void;
  /** Places a 0.4 s crossfade at every sequence cut when enabled. */
  sequenceTransition: SequenceTransitionKind | "none";
  onSequenceTransitionChange: (choice: SequenceTransitionKind | "none") => void;
  /** Authored transition length in seconds, clamped to the shortest neighbour. */
  sequenceTransitionSeconds: string;
  sequenceTransitionAudio: string;
  onSequenceTransitionSecondsChange: (value: string) => void;
  /** Gain curve of the sound across each cut (`constantGain` is the default). */
  onSequenceTransitionAudioChange: (key: string) => void;
  /** Delivery frame key (see `SEQUENCE_OUTPUT_FRAMES`); "source" = no override. */
  sequenceOutputFrame: string;
  onSequenceOutputFrameChange: (key: string) => void;
  /** Encoder tier for the final render ("default" keeps the daemon's own). */
  sequenceQuality: string;
  sequenceOutputLoudness: string;
  sequenceCaptionSidecar: string;
  sequenceKeyframe: string;
  sequenceBitrateCap: string;
  sequenceIntraOnly: boolean;
  sequencePixelAspect: string;
  sequenceH264Level: string;
  onSequenceQualityChange: (key: string) => void;
  /** Target integrated loudness of the delivery (`off` leaves the mix alone). */
  onSequenceOutputLoudnessChange: (key: string) => void;
  /** Which caption file rides next to the delivery (`none` writes none). */
  onSequenceCaptionSidecarChange: (key: string) => void;
  /** Seconds between keyframes in the delivered file (`auto` = encoder default). */
  onSequenceKeyframeChange: (key: string) => void;
  /** kbps ceiling on the delivered picture (`auto` writes no cap). */
  onSequenceBitrateCapChange: (key: string) => void;
  /** Key every frame of the delivery instead of spacing them. */
  onSequenceIntraOnlyChange: (on: boolean) => void;
  /** Pixel aspect the delivered file signals (`auto` keeps square pixels). */
  onSequencePixelAspectChange: (key: string) => void;
  /** H.264 level the file declares (`auto` lets the encoder pick). */
  onSequenceH264LevelChange: (key: string) => void;
  /** How the picture fills the delivery frame ("fit" letterboxes, the default). */
  sequenceOutputScaling: string;
  onSequenceOutputScalingChange: (key: string) => void;
  /** Whether the delivered file carries sound at all (FilmCraft's `include_audio`). */
  sequenceAudio: boolean;
  onSequenceAudioChange: (on: boolean) => void;
  /** Channels the delivered file carries (FilmCraft's `AudioSettings.channels`). */
  sequenceAudioChannels: string;
  onSequenceAudioChannelsChange: (key: string) => void;
  /** The rate the file is encoded at; "grid" keeps the program's own rate. */
  sequenceDeliveryRate: string;
  onSequenceDeliveryRateChange: (key: string) => void;
  /** What the delivered file is: a video file ("video") or sound only ("audio"). */
  sequenceOutputMedia: string;
  onSequenceOutputMediaChange: (key: string) => void;
  /** Delivered slice of the program, as typed; empty means the whole program. */
  sequenceRangeStart: string;
  sequenceRangeLength: string;
  onSequenceRangeStartChange: (value: string) => void;
  onSequenceRangeLengthChange: (value: string) => void;
  /** The range the plan will carry (floored to the grid), or "" for the whole program. */
  sequenceRangeSummary: string;
  /** Where that range came from: "手填" (typed) or "入/出点" (the sequence marks). */
  sequenceRangeSource: string;
  /** FilmCraft's `Sequence.mark_in` / `mark_out`, on the program clock. */
  sequenceMarkIn: number | null;
  sequenceMarkOut: number | null;
  /** Why a mark pair could not become a range (empty while it can). */
  sequenceMarkError: string;
  onMarkSequenceIn: () => void;
  onMarkSequenceOut: () => void;
  onClearSequenceMarks: () => void;
  /** The authored frame grid key ("source" follows the footage). */
  sequenceFrameRate: string;
  onSequenceFrameRateChange: (key: string) => void;
  /** One picture-in-picture clip on the overlay track, or null when there is none. */
  sequenceOverlay: SequenceOverlay | null;
  onAddSequenceOverlay: () => void;
  onRemoveSequenceOverlay: () => void;
  onCycleSequenceOverlayCorner: () => void;
  onCycleSequenceOverlaySize: () => void;
  /** Cycle the card's alpha fade in/out: 0 → 0.2 → 0.5 → 1 s. */
  onCycleSequenceOverlayFade: (side: "in" | "out") => void;
  /** Program second the overlay appears at, as typed. */
  onSequenceOverlayStartChange: (value: string) => void;
  onToggleSequenceMute: (id: string) => void;
  onCycleSequenceGain: (id: string) => void;
  /** Cycle a clip's playback speed (0.5× → 1× → 2×). */
  onCycleSequenceSpeed: (id: string) => void;
  /** Flip a clip's playback direction (FilmCraft's `TrackItem.reverse`). */
  onToggleSequenceReverse: (id: string) => void;
  /** FilmCraft's Add Frame Hold: freeze this clip's picture on its first frame. */
  onToggleSequenceHold: (id: string) => void;
  onMoveSequenceClip: (id: string, delta: -1 | 1) => void;
  /** Step the band back / forward one named edit (FilmCraft's History). */
  onUndoSequence: () => void;
  onRedoSequence: () => void;
  /** Label of the step each button would apply, empty when the stack is empty. */
  sequenceUndoLabel: string;
  sequenceRedoLabel: string;
  /** Whether the per-clip source-window row is open. */
  sequenceRangesOpen: boolean;
  onToggleSequenceRanges: () => void;
  /** Whether the per-clip fade row is open. */
  sequenceFadesOpen: boolean;
  onToggleSequenceFades: () => void;
  /** Program second the razor cuts at, as typed. */
  sequenceRazorSec: string;
  onSequenceRazorSecChange: (value: string) => void;
  onSplitSequence: () => void;
  onCycleSequenceFade: (id: string, which: "in" | "out") => void;
  /** The join before a clip: follow the band, a hard cut, or its own kind. */
  onSequenceTransitionInChange: (
    id: string,
    choice: "follow" | "hard" | SequenceTransitionKind,
  ) => void;
  /** The join's own transition length in seconds; empty follows the band. */
  onSequenceTransitionLengthChange: (id: string, value: string) => void;
  sequenceCaptionsOpen: boolean;
  onToggleSequenceCaptions: () => void;
  sequenceCaptionMode: SequenceCaptionMode;
  onSequenceCaptionModeChange: (mode: SequenceCaptionMode) => void;
  sequenceCaptionStyle: SequenceCaptionStyle;
  onSequenceCaptionStyleChange: (style: SequenceCaptionStyle) => void;
  /** Patch one authored line: its words, or the window it covers. */
  onSequenceCaptionChange: (id: string, index: number, patch: Partial<SequenceCaptionLine>) => void;
  onAddSequenceCaption: (id: string) => void;
  onRemoveSequenceCaption: (id: string, index: number) => void;
  onSequenceRangeChange: (id: string, patch: { start?: string; duration?: string }) => void;
  onSequenceFramingChange: (id: string, aspect: SequenceFrameAspect) => void;
  onCycleSequenceRotation: (id: string) => void;
  /** burn-in needs fontconfig fonts; metadata mode always works. */
  burnInSubtitles: boolean;
}

const EMPTY_CUTS: SceneCuts["cuts"] = [];

/** ` · 9:16` / ` · 90°` suffix for the clip tooltip, empty when untouched. */
function framingNote(clip: SequenceClip): string {
  const parts: string[] = [];
  if (clip.framing?.aspect && clip.framing.aspect !== "source") parts.push(clip.framing.aspect);
  if (clip.framing?.rotation && clip.framing.rotation !== "0") parts.push(`${clip.framing.rotation}°`);
  return parts.length ? ` · ${parts.join(" ")}` : "";
}

/** Extra panel height the sequence band needs so the lanes keep their space. */
/**
 * The band wraps onto a second line once the clip strip, the summary and the
 * actions no longer fit side by side (1280 px with two clips already wraps), so
 * it always reserves two rows. A single fixed line made the action row overlap
 * the clip blocks and swallow their clicks.
 */
const SEQUENCE_BAND_PX = 74;

/** Height of the per-clip caption row that opens under the sequence band. */
const SEQUENCE_CAPTION_PX = 34;

// The ruler marks (ticks, scene cuts, user markers) and the waveform bars only
// depend on the media/analysis data, never on the playhead. Keeping them in
// memoised layers means a seek re-renders the playhead, not ~1200 SVG rects.
const RulerMarks = React.memo(function RulerMarks({
  ticks,
  cuts,
  markers,
  totalSec,
  onSeek,
}: {
  ticks: { sec: number; left: string }[];
  cuts: SceneCuts["cuts"];
  markers: TimelineMarker[];
  totalSec: number;
  onSeek: (sec: number) => void;
}) {
  const pct = (sec: number) => `${Math.max(0, Math.min(100, (sec / totalSec) * 100))}%`;
  return (
    <>
      {ticks.map((t, idx) => (
        <div key={idx} className="ave-ruler-tick" style={{ left: t.left }}>
          {secondsToCleanString(t.sec, 1)}s
        </div>
      ))}
      {cuts.map((c) => {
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
      {markers.map((m) => (
        <div
          key={m.id}
          className="ave-user-marker"
          style={{ left: pct(m.sec) }}
          title={`${m.label} @ ${secondsToCleanString(m.sec, 2)}s`}
          onClick={(e) => {
            e.stopPropagation();
            onSeek(m.sec);
          }}
        />
      ))}
    </>
  );
});

const WaveformLayer = React.memo(function WaveformLayer({
  bars,
  selected,
  audioCodec,
  analyzingMedia,
  onAnalyzeWaveform,
}: {
  bars: number[];
  selected: boolean;
  audioCodec: string | null;
  analyzingMedia: boolean;
  onAnalyzeWaveform: () => void;
}) {
  if (!selected) {
    return (
      <span className="ave-status-msg" style={{ paddingLeft: 12 }}>
        A1 音频轨
      </span>
    );
  }
  if (bars.length === 0) {
    return (
      <div
        style={{
          width: "100%",
          height: 30,
          margin: "0 4px",
          borderRadius: 3,
          background: "rgba(45, 157, 120, 0.08)",
          border: "1px dashed rgba(45, 157, 120, 0.28)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 9px",
        }}
      >
        <span className="ave-status-msg">
          {audioCodec ? `音轨 (${audioCodec}) · 尚未提取真实波形` : "当前素材无音轨或未分析"}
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
    );
  }
  return (
    <svg
      className="ave-waveform-svg"
      viewBox={`0 0 ${bars.length * 4} 34`}
      preserveAspectRatio="none"
      aria-label="音频波形图"
    >
      {bars.map((amp, i) => {
        const h = Math.max(3, amp * 28);
        const y = (34 - h) / 2;
        return (
          <rect
            key={i}
            x={i * 4 + 0.5}
            y={y}
            width={2.5}
            height={h}
            rx={1}
            fill="#2d9d78"
            fillOpacity={0.85}
          />
        );
      })}
    </svg>
  );
});

export function TimelineDeck({
  height,
  focused,
  onFocus,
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
  renderBarState,
  zoom,
  onZoomChange,
  snapEnabled,
  onToggleSnap,
  markers,
  onAddMarker,
  v1Visible,
  v1Locked,
  a1Muted,
  a1Solo,
  a1GainMilli,
  onToggleV1Visible,
  onToggleV1Locked,
  onToggleA1Muted,
  onToggleA1Solo,
  onCycleA1Gain,
  onSelectObjectTrack,
  onAnalyzeWaveform,
  onAnalyzeCuts,
  analyzingMedia,
  sequence,
  sequenceRate,
  sequenceTotalSec,
  sequenceError,
  sequenceBusy,
  onAppendSequenceClip,
  onRemoveSequenceClip,
  onClearSequence,
  onSubmitSequence,
  onEstimateSequence,
  sequenceTransition,
  onSequenceTransitionChange,
  sequenceTransitionSeconds,
  sequenceTransitionAudio,
  onSequenceTransitionSecondsChange,
  onSequenceTransitionAudioChange,
  sequenceOutputFrame,
  onSequenceOutputFrameChange,
  sequenceQuality,
  sequenceOutputLoudness,
  sequenceOutputScaling,
  onSequenceOutputScalingChange,
  sequenceAudio,
  onSequenceAudioChange,
  sequenceAudioChannels,
  onSequenceAudioChannelsChange,
  sequenceDeliveryRate,
  onSequenceDeliveryRateChange,
  sequenceOutputMedia,
  onSequenceOutputMediaChange,
  onSequenceQualityChange,
  onSequenceOutputLoudnessChange,
  sequenceCaptionSidecar,
  onSequenceCaptionSidecarChange,
  sequenceKeyframe,
  onSequenceKeyframeChange,
  sequenceBitrateCap,
  onSequenceBitrateCapChange,
  sequenceIntraOnly,
  onSequenceIntraOnlyChange,
  sequencePixelAspect,
  onSequencePixelAspectChange,
  sequenceH264Level,
  onSequenceH264LevelChange,
  sequenceRangeStart,
  sequenceRangeLength,
  onSequenceRangeStartChange,
  onSequenceRangeLengthChange,
  sequenceRangeSummary,
  sequenceRangeSource,
  sequenceMarkIn,
  sequenceMarkOut,
  sequenceMarkError,
  onMarkSequenceIn,
  onMarkSequenceOut,
  onClearSequenceMarks,
  sequenceFrameRate,
  onSequenceFrameRateChange,
  sequenceOverlay,
  onAddSequenceOverlay,
  onRemoveSequenceOverlay,
  onCycleSequenceOverlayCorner,
  onCycleSequenceOverlaySize,
  onCycleSequenceOverlayFade,
  onSequenceOverlayStartChange,
  onToggleSequenceMute,
  onCycleSequenceGain,
  onCycleSequenceSpeed,
  onToggleSequenceReverse,
  onToggleSequenceHold,
  onMoveSequenceClip,
  onUndoSequence,
  onRedoSequence,
  sequenceUndoLabel,
  sequenceRedoLabel,
  sequenceRangesOpen,
  onToggleSequenceRanges,
  sequenceFadesOpen,
  onToggleSequenceFades,
  sequenceRazorSec,
  onSequenceRazorSecChange,
  onSplitSequence,
  onCycleSequenceFade,
  onSequenceTransitionInChange,
  onSequenceTransitionLengthChange,
  sequenceCaptionsOpen,
  onToggleSequenceCaptions,
  sequenceCaptionMode,
  onSequenceCaptionModeChange,
  sequenceCaptionStyle,
  onSequenceCaptionStyleChange,
  onSequenceCaptionChange,
  onAddSequenceCaption,
  onRemoveSequenceCaption,
  onSequenceRangeChange,
  onSequenceFramingChange,
  onCycleSequenceRotation,
  burnInSubtitles,
}: TimelineDeckProps) {
  const trackAreaRef = useRef<HTMLDivElement>(null);
  // What the band will actually submit: cue count plus the destination (sidecar
  // or burned-in) and, for burn-in, the placement the renderer will draw.
  const captionCount = countSequenceCaptions(sequence.map((entry) => entry.clip));
  // Framing is per clip, so the summary only counts how many clips will be
  // cropped or rotated — the popover on each clip names the exact box.
  const framedCount = sequence.filter((entry) => {
    const framing = entry.clip.framing;
    return Boolean(framing && (framing.aspect !== "source" || framing.rotation !== "0"));
  }).length;
  const framingSummary = framedCount ? ` · ${framedCount} 段改画幅` : "";
  // Fades are per clip and floored to the grid, so count the clips that survive
  // the clamp rather than the keystrokes that produced them.
  const fadedCount = sequence.filter((entry) => {
    const fade = resolveSequenceFade(entry, sequenceRate);
    return fade.inSec.num !== "0" || fade.outSec.num !== "0";
  }).length;
  const fadeSummary = fadedCount ? ` · ${fadedCount} 段淡化` : "";
  // Only the clips whose speed will change the render: 1× is the default.
  const speedCount = sequence.filter(
    (entry) => entry.speed.num !== "1" || entry.speed.den !== "1",
  ).length;
  const speedSummary = speedCount ? ` · ${speedCount} 段变速` : "";
  const reverseCount = sequence.filter((entry) => entry.clip.reverse).length;
  const reverseSummary = reverseCount ? ` · ${reverseCount} 段倒放` : "";
  const holdCount = sequence.filter((entry) => entry.clip.hold).length;
  const holdSummary = holdCount ? ` · ${holdCount} 段定格` : "";
  // The applied length floors to the grid and halves at the shortest neighbour;
  // the summary shows that number, not the raw keystroke.
  const requestedTransition = Math.max(
    0,
    Number(sequenceTransitionSeconds) || 0,
  );
  const shortestClip = sequence.reduce(
    (best, entry) => Math.min(best, rationalToSeconds(entry.recordRange.duration)),
    Number.POSITIVE_INFINITY,
  );
  const transitionMaxSeconds = Number.isFinite(shortestClip)
    ? Math.min(MAX_TRANSITION_SECONDS, Math.max(MIN_TRANSITION_SECONDS, shortestClip / 2))
    : MAX_TRANSITION_SECONDS;
  const transitionApplied = Math.min(requestedTransition, transitionMaxSeconds);
  const transitionLabelSeconds = Number(transitionApplied.toFixed(2));
  // What the band will actually submit, per cut: each join keeps its own kind and
  // its own length, floored to the grid and clamped to half of both neighbours.
  // The summary reads this plan rather than the keystroke, so it can no longer
  // print a length the renderer will not use.
  const bandTransitionFrames = transitionLengthFrames(
    sequenceTransitionSeconds,
    0n,
    sequenceRate,
  );
  const cuts =
    sequenceTransition === "none"
      ? []
      : planSequenceCuts(sequence, sequenceRate, sequenceTransition, bandTransitionFrames);
  const cutKinds = cuts.map((cut) => cut.kind);
  const transitionCount = cuts.length;
  const mixedKinds = new Set(cutKinds).size > 1;
  const cutSeconds = cuts.map((cut) => Number(cut.seconds.toFixed(2)));
  const uniformSeconds = new Set(cutSeconds).size === 1 ? cutSeconds[0]! : null;
  const transitionAudioLabel = SEQUENCE_AUDIO_CURVES.find(
    (choice) => choice.key === sequenceTransitionAudio,
  )?.label;
  const outputFrameLabel = SEQUENCE_OUTPUT_FRAMES.find(
    (frame) => frame.key === sequenceOutputFrame,
  )?.label;
  const qualityLabel = SEQUENCE_OUTPUT_QUALITIES.find(
    (tier) => tier.key === sequenceQuality,
  )?.label;
  const loudnessLabel = SEQUENCE_OUTPUT_LOUDNESS.find(
    (choice) => choice.key === sequenceOutputLoudness,
  )?.label;
  const captionSidecarLabel = SEQUENCE_CAPTION_SIDECARS.find(
    (choice) => choice.key === sequenceCaptionSidecar,
  )?.label;
  const keyframeLabel = SEQUENCE_KEYFRAME_CHOICES.find(
    (choice) => choice.key === sequenceKeyframe,
  )?.label;
  const bitrateCapLabel = SEQUENCE_BITRATE_CAPS.find(
    (choice) => choice.key === sequenceBitrateCap,
  )?.label;
  const pixelAspectLabel = SEQUENCE_PIXEL_ASPECTS.find(
    (choice) => choice.key === sequencePixelAspect,
  )?.label;
  const h264LevelLabel = SEQUENCE_H264_LEVELS.find(
    (choice) => choice.key === sequenceH264Level,
  )?.label;
  const scalingLabel = SEQUENCE_OUTPUT_SCALINGS.find(
    (choice) => choice.key === sequenceOutputScaling,
  )?.label;
  const audioChannelsLabel = SEQUENCE_AUDIO_CHANNELS.find(
    (choice) => choice.key === sequenceAudioChannels,
  )?.label;
  const audioSummary = sequenceAudio ? "" : " · 静音交付";
  const deliveryRateLabel = SEQUENCE_DELIVERY_RATES.find(
    (choice) => choice.key === sequenceDeliveryRate,
  )?.label;
  const deliveryRateSummary =
    sequenceDeliveryRate !== "grid" && deliveryRateLabel ? ` · 交付 ${deliveryRateLabel}` : "";
  const mediaSummary = sequenceOutputMedia === "audio" ? " · 纯音频交付" : "";
  // The overlay is bounded by the dissolved program: its own length shrinks to
  // whatever the transitions leave, and its start is backed off so it still fits.
  const programSec = dissolvedProgramSeconds(sequenceTotalSec, cuts);
  // The In/Out marks as the operator set them; the range itself is decided in
  // App (typed fields first), so this only names what is marked.
  const markSummary =
    sequenceMarkIn === null && sequenceMarkOut === null
      ? ""
      : [
          sequenceMarkIn === null ? null : `入 ${secondsToCleanString(sequenceMarkIn, 2)}s`,
          sequenceMarkOut === null ? null : `出 ${secondsToCleanString(sequenceMarkOut, 2)}s`,
        ]
          .filter((part): part is string => part !== null)
          .join(" · ");
  const overlayDurationSec = sequenceOverlay
    ? Math.min(rationalToSeconds(sequenceOverlay.clip.range.duration), programSec)
    : 0;
  const overlayMaxStart = Math.max(0, Number((programSec - overlayDurationSec).toFixed(2)));
  // A card fade is an alpha ramp, so it reads next to the corner and size rather
  // than in the main-track 「淡化」 row: " 入0.2s 出0.5s".
  const overlayFadeSummary = sequenceOverlay
    ? `${Number(sequenceOverlay.fadeIn ?? "0") > 0 ? ` 入${sequenceOverlay.fadeIn}s` : ""}${
        Number(sequenceOverlay.fadeOut ?? "0") > 0 ? ` 出${sequenceOverlay.fadeOut}s` : ""
      }`
    : "";
  const overlayStartSec = floorToSequenceFrames(
    Math.min(Math.max(0, Number(sequenceOverlay?.start ?? "0") || 0), overlayMaxStart),
    sequenceRate,
  );
  const captionSummary = !sequenceCaptionsOpen
    ? ""
    : sequenceCaptionMode === "burn-in"
      ? `字幕 ${captionCount} 条 · 烧录${sequenceCaptionStyle.anchor === "top" ? "顶部" : "底部"}${
          sequenceCaptionStyle.size === "large"
            ? "大"
            : sequenceCaptionStyle.size === "small"
              ? "小"
              : "中"
        }${
          sequenceCaptionStyle.color && sequenceCaptionStyle.color !== "white"
            ? `·${{ yellow: "黄", black: "黑" }[sequenceCaptionStyle.color]}字`
            : ""
        }${
          sequenceCaptionStyle.outline && sequenceCaptionStyle.outline !== "thin"
            ? `·${sequenceCaptionStyle.outline === "none" ? "无描边" : "粗边"}`
            : ""
        }${sequenceCaptionStyle.background === "box" ? "·黑底" : ""}`
      : `字幕 ${captionCount} 条 · 侧车`;
  const [snapGuideSec, setSnapGuideSec] = useState<number | null>(null);

  // Identity-stable wrappers so the memoised layers below keep bailing out even
  // though callers pass fresh inline handlers on every studio render.
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const onAnalyzeWaveformRef = useRef(onAnalyzeWaveform);
  onAnalyzeWaveformRef.current = onAnalyzeWaveform;
  const seekStable = useCallback((sec: number) => onSeekRef.current(sec), []);
  const analyzeWaveformStable = useCallback(() => onAnalyzeWaveformRef.current(), []);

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

  const snapTargets = useMemo(() => {
    const pts = [0, totalSec, playheadSec];
    for (const c of sceneCuts?.cuts ?? []) {
      const n = Number(c.ptsTime);
      if (Number.isFinite(n)) pts.push(n);
    }
    for (const m of markers) pts.push(m.sec);
    return pts;
  }, [totalSec, playheadSec, sceneCuts, markers]);

  const ticks = useMemo(() => {
    const count = Math.max(4, Math.min(20, Math.round(8 * zoom)));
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

  const applySnap = (sec: number): number => {
    if (!snapEnabled) {
      setSnapGuideSec(null);
      return sec;
    }
    const threshold = Math.max(0.06, (totalSec / zoom) * 0.015);
    const { snapped, target } = snapToTargets(sec, snapTargets, threshold);
    setSnapGuideSec(target);
    return snapped;
  };

  const startTrimDrag = (mode: "in" | "out" | "slide", event: React.PointerEvent) => {
    if (v1Locked) return;
    event.preventDefault();
    event.stopPropagation();
    const origStartStr = startSec;
    const origDurStr = durSec;
    const origStart = parsedStart;
    const origEnd = parsedStart + parsedDur;
    const dragOriginSec = clientXToSeconds(event.clientX);

    const onMove = (moveEvent: PointerEvent) => {
      const rawSec = clientXToSeconds(moveEvent.clientX);
      if (mode === "in") {
        const sec = applySnap(rawSec);
        const nextStart = Math.max(0, Math.min(sec, origEnd - 0.04));
        const clamped = clampTrimWindow(nextStart, origEnd - nextStart, totalSec);
        onTrimRangeChange(
          secondsToCleanString(clamped.start),
          secondsToCleanString(clamped.duration),
        );
      } else if (mode === "out") {
        const sec = applySnap(rawSec);
        const nextEnd = Math.max(origStart + 0.04, Math.min(sec, totalSec));
        const clamped = clampTrimWindow(origStart, nextEnd - origStart, totalSec);
        onTrimRangeChange(
          secondsToCleanString(clamped.start),
          secondsToCleanString(clamped.duration),
        );
      } else {
        const delta = rawSec - dragOriginSec;
        const slid = slideTrimWindow(origStart, parsedDur, delta, totalSec);
        const snappedStart = applySnap(slid.start);
        const finalSlide = slideTrimWindow(snappedStart, parsedDur, 0, totalSec);
        onTrimRangeChange(
          secondsToCleanString(finalSlide.start),
          secondsToCleanString(finalSlide.duration),
        );
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        onTrimRangeChange(origStartStr, origDurStr);
        cleanup();
      }
    };
    const cleanup = () => {
      setSnapGuideSec(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("keydown", onKey);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("keydown", onKey);
  };

  const waveformBars = useMemo(() => {
    if (waveform && waveform.buckets.length > 0) {
      const values = waveform.buckets.map((b) => Math.max(0.06, Math.min(1, Number(b) || 0.08)));
      const maxVal = Math.max(...values, 0.1);
      return values.map((v) => v / maxVal);
    }
    return [];
  }, [waveform]);

  const renderLabel =
    renderBarState === "green"
      ? "预览已缓存"
      : renderBarState === "yellow"
        ? "待审批/渲染"
        : renderBarState === "red"
          ? "草稿未提交/待渲染"
          : "空闲";

  return (
    <section
      className={`ave-panel-frame ave-timeline ${focused ? "focused" : ""}`}
      style={{
        height:
          height +
          (sequence.length > 0
            ? SEQUENCE_BAND_PX +
              (sequenceRangesOpen ? SEQUENCE_CAPTION_PX : 0) +
              (sequenceCaptionsOpen ? SEQUENCE_CAPTION_PX : 0)
            : 0),
      }}
      aria-label="多轨非线性时间线"
      data-focus-scope="timeline"
      onPointerDown={onFocus}
    >
      <div className="ave-timeline-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ fontWeight: 600, fontSize: 11.5 }}>时间线 Timeline</span>
          <span className="ave-timecode">{formatTimecode(playheadSec, fps)}</span>
          {selectedAsset && (
            <span className="ave-badge accent">
              入 {secondsToCleanString(parsedStart, 2)}s → 出{" "}
              {secondsToCleanString(parsedStart + parsedDur, 2)}s (
              {secondsToCleanString(parsedDur, 2)}s)
            </span>
          )}
          {renderBarState !== "none" && (
            <span
              className={`ave-badge ${
                renderBarState === "green"
                  ? "ok"
                  : renderBarState === "yellow"
                    ? "warn"
                    : "danger"
              }`}
              title="渲染状态条：绿=已产出缓存，黄=待审批/进行中，红=草稿变更/失败"
            >
              {renderLabel}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {/* Undo lives in the toolbar, not in the band: clearing the band removes
              its own buttons, and that is exactly when undo matters most. */}
          {/* The step's name lives in the title, not in the aria-label: the band's
              fields are queried by label ("第 2 段画幅"), and a label that repeats
              them would make every one of those queries ambiguous. */}
          <button
            type="button"
            className="secondary sm"
            aria-label="撤销上一步"
            data-sequence-undo={sequenceUndoLabel}
            title={
              sequenceUndoLabel
                ? `撤销上一步：${sequenceUndoLabel} (Ctrl+Z)`
                : "没有可撤销的序列编辑"
            }
            disabled={!sequenceUndoLabel}
            onClick={onUndoSequence}
          >
            ↶ 撤销
          </button>
          <button
            type="button"
            className="secondary sm"
            aria-label="重做一步"
            data-sequence-redo={sequenceRedoLabel}
            title={
              sequenceRedoLabel
                ? `重做一步：${sequenceRedoLabel} (Ctrl+Shift+Z)`
                : "没有可重做的序列编辑"
            }
            disabled={!sequenceRedoLabel}
            onClick={onRedoSequence}
          >
            ↷ 重做
          </button>
          <button
            type="button"
            className={`secondary sm ${snapEnabled ? "active" : ""}`}
            aria-pressed={snapEnabled}
            onClick={onToggleSnap}
            title="磁吸开关 (S)：自动吸附切点、标记与首尾"
          >
            吸附 S
          </button>
          <button
            type="button"
            className="secondary sm"
            disabled={!selectedAsset}
            onClick={onAddMarker}
            title="在播放头位置添加彩色标记 (M)"
          >
            +标记
          </button>
          <button
            type="button"
            className="secondary sm"
            disabled={!selectedAsset}
            onClick={onAppendSequenceClip}
            title="把当前裁剪窗口追加到串联序列末尾（多片段 concat 渲染）"
          >
            +序列
          </button>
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
              onClick={() => onZoomChange(Math.max(1, Number((zoom / 1.5).toFixed(2))))}
              title="缩小时间线 (-)"
            >
              −
            </button>
            <button type="button" onClick={() => onZoomChange(1)} title="适配全长 (\)">
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => onZoomChange(Math.min(6, Number((zoom * 1.5).toFixed(2))))}
              title="放大时间线 (=)"
            >
              +
            </button>
          </div>
        </div>
      </div>

      {sequence.length > 0 && (
        <div className="ave-seq-band" aria-label="串联序列">
          <div className="ave-seq-band-head">
            <span className="ave-track-tag seq">SEQ</span>
            {v1Locked && (
              <span
                className="ave-badge warn"
                title="V1 已锁定：序列带的所有编辑（追加/移除/重排/切开/清空/逐段参数）都会被拒绝，解锁后才能改"
              >
                锁定
              </span>
            )}
            <span className="ave-seq-summary" data-testid="sequence-summary">
              {sequence.length} 段 · 总时长 {secondsToCleanString(sequenceTotalSec, 2)}s
              {sequenceRate ? ` · ${sequenceRate.num}/${sequenceRate.den} fps 栅格` : " · 帧栅格未知"}
              {transitionCount > 0
                ? ` · ${transitionCount} 个 ${
                    uniformSeconds !== null
                      ? `${uniformSeconds}s`
                      : `${cutSeconds.map((seconds) => `${seconds}s`).join("/")}`
                  } ${mixedKinds ? "转场" : SEQUENCE_TRANSITION_LABEL[cutKinds[0]!]}${
                    sequenceTransitionAudio !== "constantGain" && transitionAudioLabel
                      ? ` · 音频${transitionAudioLabel}`
                      : ""
                  }`
                : ""}
              {sequenceOutputFrame !== "source" && outputFrameLabel
                ? ` · 成片 ${outputFrameLabel}`
                : ""}
              {sequenceQuality !== "default" && qualityLabel ? ` · 画质 ${qualityLabel}` : ""}
              {sequenceOutputLoudness !== "off" && loudnessLabel
                ? ` · 响度 ${loudnessLabel}`
                : ""}
              {sequenceCaptionSidecar !== "none" && captionSidecarLabel
                ? ` · 字幕文件 ${captionSidecarLabel}`
                : ""}
              {sequenceKeyframe !== "auto" && keyframeLabel && sequenceOutputMedia !== "audio"
                ? ` · 关键帧 ${keyframeLabel}`
                : ""}
              {sequenceIntraOnly && sequenceOutputMedia !== "audio"
                ? " · 全帧内（每帧关键帧）"
                : ""}
              {sequenceBitrateCap !== "auto" && bitrateCapLabel && sequenceOutputMedia !== "audio"
                ? ` · 码率上限 ${bitrateCapLabel}`
                : ""}
              {sequenceOutputFrame !== "source" && sequenceOutputScaling !== "fit" && scalingLabel
                ? ` · 铺满 ${scalingLabel}`
                : ""}
              {sequencePixelAspect !== "auto" && pixelAspectLabel && sequenceOutputMedia !== "audio"
                ? ` · 像素比 ${pixelAspectLabel}`
                : ""}
              {sequenceH264Level !== "auto" && h264LevelLabel && sequenceOutputMedia !== "audio"
                ? ` · 级别 ${h264LevelLabel}`
                : ""}
              {sequenceAudio && sequenceAudioChannels !== "mix" && audioChannelsLabel
                ? ` · ${audioChannelsLabel}交付`
                : ""}
              {audioSummary}
              {deliveryRateSummary}
              {mediaSummary}
              {sequenceRangeSummary
                ? ` · 区间 ${sequenceRangeSummary}${sequenceRangeSource ? `（${sequenceRangeSource}）` : ""}`
                : ""}
              {sequenceOverlay
                ? ` · 画中画 ${OVERLAY_CORNER_LABEL[sequenceOverlay.corner]} ${sequenceOverlay.sizePercent}% @${Number(overlayStartSec.toFixed(2))}s${overlayFadeSummary}`
                : ""}
              {framingSummary}
              {fadeSummary}
              {speedSummary}
              {reverseSummary}
              {holdSummary}
              {captionSummary ? ` · ${captionSummary}` : ""}
            </span>
          </div>
          <div className="ave-seq-strip" role="list" aria-label="序列片段">
            {sequence.map((entry, index) => {
              const seconds = rationalToSeconds(entry.recordRange.duration);
              return (
                <div
                  key={entry.clip.id}
                  role="listitem"
                  className="ave-seq-block"
                  data-testid="sequence-clip"
                  style={{ flexGrow: Math.max(1, seconds) }}
                  title={`#${index + 1} ${entry.clip.assetName} · ${secondsToCleanString(seconds, 2)}s${
                    entry.still ? "（静帧）" : ""
                  }${
                    entry.speed.num !== "1" || entry.speed.den !== "1"
                      ? `（${formatSequenceSpeed(entry.speed)}）`
                      : ""
                  }${entry.aligned ? "（已对齐到序列帧栅格）" : ""}${framingNote(entry.clip)}`}
                >
                  <span className="ave-seq-index">{index + 1}</span>
                  <button
                    type="button"
                    className="ave-seq-move"
                    aria-label={`前移序列第 ${index + 1} 段`}
                    disabled={index === 0}
                    title="与前一段交换顺序（记录时间随顺序重排）"
                    onClick={() => onMoveSequenceClip(entry.clip.id, -1)}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    className="ave-seq-move"
                    aria-label={`后移序列第 ${index + 1} 段`}
                    disabled={index === sequence.length - 1}
                    title="与后一段交换顺序（记录时间随顺序重排）"
                    onClick={() => onMoveSequenceClip(entry.clip.id, 1)}
                  >
                    →
                  </button>
                  <span className="ave-seq-name">{entry.clip.assetName}</span>
                  <span className="ave-seq-dur">{secondsToCleanString(seconds, 2)}s</span>
                  {entry.still && (
                    <span
                      className="ave-badge"
                      title="静态图：一个画面按序列栅格循环播放整段时长"
                    >
                      静帧
                    </span>
                  )}
                  {!entry.still && (
                    <button
                      type="button"
                      className={`ave-seq-speed ${
                        entry.speed.num !== "1" || entry.speed.den !== "1" ? "on" : ""
                      }`}
                      aria-label={`调整序列第 ${index + 1} 段速度`}
                      aria-pressed={entry.speed.num !== "1" || entry.speed.den !== "1"}
                      title={`播放速度 ${formatSequenceSpeed(entry.speed)}（点击切换 0.5× / 1× / 2×；片段时长不变，读入的素材长度按时长×速度）`}
                      onClick={() => onCycleSequenceSpeed(entry.clip.id)}
                    >
                      {formatSequenceSpeed(entry.speed)}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`ave-seq-gain ${entry.muted ? "muted" : ""}`}
                    aria-label={`调整序列第 ${index + 1} 段增益`}
                    aria-pressed={entry.muted || entry.gainMilli !== "0"}
                    title={`片段增益 ${formatGainDb(entry.gainMilli)} dB（点击切换 0 / −6 / −12 / −24 dB）`}
                    onClick={() => onCycleSequenceGain(entry.clip.id)}
                  >
                    {formatGainDb(entry.gainMilli)}dB
                  </button>
                  <button
                    type="button"
                    className={`ave-seq-mute ${entry.muted ? "on" : ""}`}
                    aria-label={`静音序列第 ${index + 1} 段`}
                    aria-pressed={entry.muted}
                    title="片段静音（volume=-inf dB）"
                    onClick={() => onToggleSequenceMute(entry.clip.id)}
                  >
                    M
                  </button>
                  {entry.aligned && <span className="ave-badge warn">对齐</span>}
                  <button
                    type="button"
                    className="ave-seq-remove"
                    aria-label={`移除序列第 ${index + 1} 段 ${entry.clip.assetName}`}
                    onClick={() => onRemoveSequenceClip(entry.clip.id)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            {sequenceOverlay && (
              <div
                role="listitem"
                className="ave-seq-block pip"
                data-testid="sequence-overlay"
                title={`V2 画中画 ${sequenceOverlay.clip.assetName} · ${secondsToCleanString(
                  overlayDurationSec,
                  2,
                )}s @${Number(overlayStartSec.toFixed(2))}s（位置与尺寸点击循环，起点可直接输入）`}
              >
                <span className="ave-track-tag fx">V2</span>
                <span className="ave-seq-name">{sequenceOverlay.clip.assetName}</span>
                <span className="ave-seq-dur">
                  {secondsToCleanString(overlayDurationSec, 2)}s
                </span>
                <label className="ave-seq-start" title="画中画出现在成片第几秒（向下对齐到帧栅格，并被夹到成片长度以内）">
                  @
                  <input
                    type="number"
                    aria-label="画中画起点"
                    min={0}
                    max={overlayMaxStart}
                    step={0.1}
                    value={sequenceOverlay.start}
                    onChange={(event) => onSequenceOverlayStartChange(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="ave-seq-gain"
                  aria-label="循环画中画位置"
                  title="画中画位置：左上 → 右上 → 左下 → 右下"
                  onClick={onCycleSequenceOverlayCorner}
                >
                  {OVERLAY_CORNER_LABEL[sequenceOverlay.corner]}
                </button>
                <button
                  type="button"
                  className="ave-seq-gain"
                  aria-label="循环画中画尺寸"
                  title="画中画尺寸：占成片宽度的 25% → 33% → 50%"
                  onClick={onCycleSequenceOverlaySize}
                >
                  {sequenceOverlay.sizePercent}%
                </button>
                <button
                  type="button"
                  className="ave-seq-gain"
                  aria-label="画中画淡入"
                  title="画中画淡入：透明度从 0 抬到 1（0 → 0.2 → 0.5 → 1 秒），不是压黑"
                  onClick={() => onCycleSequenceOverlayFade("in")}
                >
                  入 {sequenceOverlay.fadeIn ?? "0"}s
                </button>
                <button
                  type="button"
                  className="ave-seq-gain"
                  aria-label="画中画淡出"
                  title="画中画淡出：透明度从 1 落到 0（0 → 0.2 → 0.5 → 1 秒）"
                  onClick={() => onCycleSequenceOverlayFade("out")}
                >
                  出 {sequenceOverlay.fadeOut ?? "0"}s
                </button>
                <button
                  type="button"
                  className="ave-seq-remove"
                  aria-label="移除画中画"
                  onClick={onRemoveSequenceOverlay}
                >
                  ×
                </button>
              </div>
            )}
          </div>
          <div className="ave-seq-actions">
            <label className="ave-seq-transition">
              转场
              <select
                aria-label="转场"
                value={sequenceTransition}
                disabled={sequence.length < 2}
                title={`在每个剪辑点放一段${sequenceTransition === "none" ? "转场" : SEQUENCE_TRANSITION_LABEL[sequenceTransition]}：交叉淡化混合两段画面，黑场过渡先压到全黑再进入下一段（视频 xfade + 音频 acrossfade，成片时长按转场段落回收）`}
                onChange={(e) =>
                  onSequenceTransitionChange(
                    e.target.value as SequenceTransitionKind | "none",
                  )
                }
              >
                <option value="none">无</option>
                <option value="crossfade">{SEQUENCE_TRANSITION_LABEL.crossfade}</option>
                <option value="fade">{SEQUENCE_TRANSITION_LABEL.fade}</option>
                <option value="fadeWhite">{SEQUENCE_TRANSITION_LABEL.fadeWhite}</option>
                <option value="wipe">{SEQUENCE_TRANSITION_LABEL.wipe}</option>
                <option value="slide">{SEQUENCE_TRANSITION_LABEL.slide}</option>
              </select>
            </label>
            <label className="ave-seq-transition">
              时长
              <input
                type="number"
                aria-label="转场时长"
                min={MIN_TRANSITION_SECONDS}
                max={transitionMaxSeconds}
                step={0.02}
                value={sequenceTransitionSeconds}
                disabled={sequenceTransition === "none" || sequence.length < 2}
                title="转场时长（秒）：提交时向下对齐到序列帧栅格，并夹到两侧片段各一半以内"
                onChange={(e) => onSequenceTransitionSecondsChange(e.target.value)}
              />
            </label>
            <label className="ave-seq-transition">
              音频
              <select
                aria-label="转场音频"
                value={sequenceTransitionAudio}
                disabled={sequenceTransition === "none" || sequence.length < 2}
                title="转场的声音曲线（FilmCraft 的音频转场：constant_gain / constant_power）：等增益是线性交叉，独立素材在中点约掉 3 dB；等功率保持整段电平不变"
                onChange={(e) => onSequenceTransitionAudioChange(e.target.value)}
              >
                {SEQUENCE_AUDIO_CURVES.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ave-seq-output">
              成片
              <select
                aria-label="成片尺寸"
                value={sequenceOutputFrame}
                title="成片尺寸：每段裁剪/旋转后装入该画幅（怎么装由右边的「铺满」决定），预览始终是 640x360 代理"
                onChange={(e) => onSequenceOutputFrameChange(e.target.value)}
              >
                {SEQUENCE_OUTPUT_FRAMES.map((frame) => (
                  <option key={frame.key} value={frame.key}>
                    {frame.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ave-seq-output">
              铺满
              <select
                aria-label="铺满"
                value={sequenceOutputScaling}
                disabled={sequenceOutputFrame === "source"}
                title={
                  sequenceOutputFrame === "source"
                    ? "铺满方式只在选了成片尺寸时才有意义：原素材按素材自己的画幅交付"
                    : "画面怎么装进成片尺寸（FilmCraft 的 ExportSettings.scaling）：信箱=整幅可见补黑边；裁满=填满画幅、裁掉超出的部分；拉伸=填满但变形"
                }
                onChange={(e) => onSequenceOutputScalingChange(e.target.value)}
              >
                {SEQUENCE_OUTPUT_SCALINGS.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付像素比（FilmCraft 的 ExportSettings.pixel_aspect，写进 H.264 VUI）：画面尺寸不变，只改变播放器该把每个像素画成什么形状；方形以外是变形宽银幕/HDV 母版的做法，预览始终方形"
            >
              像素比
              <select
                aria-label="交付像素比"
                value={sequencePixelAspect}
                disabled={sequenceOutputMedia === "audio"}
                onChange={(e) => onSequencePixelAspectChange(e.target.value)}
              >
                {SEQUENCE_PIXEL_ASPECTS.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付声明的 H.264 级别（FilmCraft 的 ExportSettings.h264_level）：写进码流的 level 字段，给按级别验收的平台/播放器用；级别低于画面本身需要的会被抬到最低可行级别，QA 报告里同时记下写的和实际声明的"
            >
              级别
              <select
                aria-label="H.264 级别"
                value={sequenceH264Level}
                disabled={sequenceOutputMedia === "audio"}
                onChange={(e) => onSequenceH264LevelChange(e.target.value)}
              >
                {SEQUENCE_H264_LEVELS.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ave-seq-output">
              画质
              <select
                aria-label="画质"
                value={sequenceQuality}
                title="成片编码档位（libx264 恒定质量：CRF 越小越清晰、文件越大；预览始终是廉价代理）"
                onChange={(e) => onSequenceQualityChange(e.target.value)}
              >
                <option value="default">默认</option>
                {SEQUENCE_OUTPUT_QUALITIES.map((tier) => (
                  <option key={tier.key} value={tier.key}>
                    {tier.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付关键帧间隔（FilmCraft 的 ExportSettings.keyframe_distance）：关闭场景切换检测，保证写出的是严格等距的关键帧，平台拖动进度条时才有可跳的点"
            >
              关键帧
              <select
                aria-label="关键帧间隔"
                value={sequenceKeyframe}
                onChange={(e) => onSequenceKeyframeChange(e.target.value)}
              >
                {SEQUENCE_KEYFRAME_CHOICES.map((choice) => (
                  <option
                    key={choice.key}
                    value={choice.key}
                    disabled={
                      (sequenceOutputMedia === "audio" || sequenceIntraOnly) && choice.key !== "auto"
                    }
                  >
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="全帧内交付（FilmCraft 的 ExportSettings.h264_intra_only）：每帧都写成 IDR，文件可以随处起播、随处下刀，代价是体积；与关键帧间隔互斥"
            >
              <input
                type="checkbox"
                aria-label="全帧内交付"
                checked={sequenceIntraOnly}
                disabled={sequenceOutputMedia === "audio"}
                onChange={(e) => onSequenceIntraOnlyChange(e.target.checked)}
              />
              全帧内
            </label>
            <label
              className="ave-seq-output"
              title="交付码率上限（FilmCraft 的 ExportSettings.max_bitrate_kbps）：成片仍按画质档位恒定质量编码，但任何一秒的画面码率都不越过这条上限，给有上传限额的平台用；预览不受影响"
            >
              码率上限
              <select
                aria-label="交付码率上限"
                value={sequenceBitrateCap}
                onChange={(e) => onSequenceBitrateCapChange(e.target.value)}
              >
                {SEQUENCE_BITRATE_CAPS.map((choice) => (
                  <option
                    key={choice.key}
                    value={choice.key}
                    disabled={sequenceOutputMedia === "audio" && choice.key !== "auto"}
                  >
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付响度（FilmCraft 的 ExportSettings.audio.loudness）：成片渲染完后测一次整体响度（EBU R128），再按差值线性增益到目标值，峰值压到 −1 dBTP 以下；预览始终是原始混音，不参与归一"
            >
              响度
              <select
                aria-label="交付响度"
                value={sequenceOutputLoudness}
                onChange={(e) => onSequenceOutputLoudnessChange(e.target.value)}
              >
                {SEQUENCE_OUTPUT_LOUDNESS.map((choice) => (
                  <option
                    key={choice.key}
                    value={choice.key}
                    disabled={!sequenceAudio && choice.key !== "off"}
                  >
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付字幕文件（FilmCraft 的 Captions ▸ Create Sidecar File）：把 cue 列表写成独立 .srt/.vtt 随交付文件一起保存，时间走成片时钟并随交付区间平移裁剪；纯音频交付只能靠它带字幕"
            >
              字幕文件
              <select
                aria-label="交付字幕文件"
                value={sequenceCaptionSidecar}
                disabled={captionCount === 0}
                onChange={(e) => onSequenceCaptionSidecarChange(e.target.value)}
              >
                {SEQUENCE_CAPTION_SIDECARS.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-output"
              title="交付带声音（FilmCraft 的 ExportSettings.include_audio）：关掉后文件里没有音轨，不是静音的音轨；推子/静音/淡变都无处可听"
            >
              <input
                type="checkbox"
                aria-label="交付带声音"
                checked={sequenceAudio}
                onChange={(e) => onSequenceAudioChange(e.target.checked)}
              />
              声音
            </label>
            <label
              className="ave-seq-output"
              title="交付声道（FilmCraft 的 AudioSettings.channels）：混音是多少声道就写多少，还是折成单声道/立体声；单声道是左右声道的算术平均（0.5·(L+R)，不是 −3 dB 功率和），预览始终是原始混音"
            >
              声道
              <select
                aria-label="交付声道"
                value={sequenceAudioChannels}
                disabled={!sequenceAudio}
                onChange={(e) => onSequenceAudioChannelsChange(e.target.value)}
              >
                {SEQUENCE_AUDIO_CHANNELS.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ave-seq-output">
              介质
              <select
                aria-label="交付介质"
                value={sequenceOutputMedia}
                title="交付介质（FilmCraft 的 Format::is_audio_only）：纯音频只写出一条音轨（.m4a），预览仍是有画面的代理，供审片"
                onChange={(e) => onSequenceOutputMediaChange(e.target.value)}
              >
                {SEQUENCE_OUTPUT_MEDIA.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ave-seq-output">
              交付
              <select
                aria-label="交付速率"
                value={sequenceDeliveryRate}
                title="交付速率（FilmCraft 的 ExportSettings.frame_rate，缺省=跟随栅格）：只重采样写出去的文件，时间线仍是原来的栅格，剪辑点不变。名字里不带「帧率」，因为序列带的「帧率」是剪辑栅格，两个控件不能被同一个标签命中"
                onChange={(e) => onSequenceDeliveryRateChange(e.target.value)}
              >
                {SEQUENCE_DELIVERY_RATES.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="ave-seq-start"
              title="成片游标（FilmCraft 的序列播放头）：切开、入点、出点都读这个秒数，按序列帧栅格向下取整"
            >
              游标@
              <input
                type="number"
                aria-label="成片游标"
                min={0}
                step={0.1}
                value={sequenceRazorSec}
                onChange={(event) => onSequenceRazorSecChange(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="secondary sm"
              aria-label="切开序列"
              title="在游标处切开所在片段：左半保留原入点、右半从切开点继续，两半继承画幅，淡入留在左半、淡出留在右半"
              onClick={onSplitSequence}
            >
              切开
            </button>
            <div
              className="ave-seq-marks"
              aria-label="成片入出点"
              title="序列入点/出点（FilmCraft 的 Sequence.mark_in / mark_out）：手填区间优先，没填时就用这两个标记；出点含当帧，所以会把出点那一帧也写出去"
            >
              <button
                type="button"
                className={`secondary sm ${sequenceMarkIn !== null ? "active" : ""}`}
                aria-label="标记入点"
                title="把成片游标（切开位置）记为入点；不标就是成片开头"
                onClick={onMarkSequenceIn}
              >
                入点
              </button>
              <button
                type="button"
                className={`secondary sm ${sequenceMarkOut !== null ? "active" : ""}`}
                aria-label="标记出点"
                title="把成片游标（切开位置）记为出点；不标就是成片结尾。出点那一帧算在交付里"
                onClick={onMarkSequenceOut}
              >
                出点
              </button>
              {markSummary ? (
                <span className="ave-seq-mark-summary" data-testid="sequence-marks">
                  {markSummary}
                </span>
              ) : null}
              {sequenceMarkIn !== null || sequenceMarkOut !== null ? (
                <button
                  type="button"
                  className="secondary sm"
                  aria-label="清除入出点"
                  title="删掉入点/出点，交付回到全长或手填区间"
                  onClick={onClearSequenceMarks}
                >
                  清标记
                </button>
              ) : null}
              {sequenceMarkError ? (
                <span className="ave-seq-mark-note" role="alert">
                  {sequenceMarkError}
                </span>
              ) : null}
            </div>
            <label
              className="ave-seq-output"
              title="交付区间（FilmCraft ExportSettings.range）：只把成片的这一段写出去，时间线本身不变；两端向下对齐帧栅格"
            >
              区间
              <input
                type="number"
                step={0.04}
                min={0}
                aria-label="成片区间起点"
                placeholder="0"
                value={sequenceRangeStart}
                style={{ width: 56 }}
                onChange={(e) => onSequenceRangeStartChange(e.target.value)}
              />
              <input
                type="number"
                step={0.04}
                min={0}
                aria-label="成片区间长度"
                placeholder="全长"
                value={sequenceRangeLength}
                style={{ width: 56 }}
                onChange={(e) => onSequenceRangeLengthChange(e.target.value)}
              />
            </label>
            <label className="ave-seq-output">
              帧率
              <select
                aria-label="帧率"
                value={sequenceFrameRate}
                title="序列帧栅格（FilmCraft 的 Sequence Settings ▸ Timebase）：跟随素材，或把整条序列钉在某个帧率上——每段被 fps 重采样到它，成片也按它编码"
                onChange={(e) => onSequenceFrameRateChange(e.target.value)}
              >
                {SEQUENCE_FRAME_RATES.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="secondary sm"
              aria-label="画中画"
              disabled={!selectedAsset || sequence.length === 0}
              title="把当前裁剪窗口作为画中画叠加到 V2 轨（从成片 0s 开始，位置/尺寸在序列块上点击循环）"
              onClick={onAddSequenceOverlay}
            >
              画中画
            </button>
            <button
              type="button"
              className={`secondary sm ${sequenceRangesOpen ? "active" : ""}`}
              aria-pressed={sequenceRangesOpen}
              onClick={onToggleSequenceRanges}
              title="逐段编辑源素材入点/时长与画幅（提交时由 daemon 按素材校验；画幅是居中裁剪 + 四分之一转）"
            >
              逐段
            </button>
            <button
              type="button"
              className={`secondary sm ${sequenceFadesOpen ? "active" : ""}`}
              aria-pressed={sequenceFadesOpen}
              onClick={onToggleSequenceFades}
              title="逐段淡入/淡出：画面 fade + 声音 afade 用同一长度（提交时向下对齐帧栅格，且淡入淡出不重叠）"
            >
              淡化
            </button>
            <button
              type="button"
              className={`secondary sm ${sequenceCaptionsOpen ? "active" : ""}`}
              aria-pressed={sequenceCaptionsOpen}
              onClick={onToggleSequenceCaptions}
              title="为每个片段编辑一句字幕（侧车 mov_text 或烧录）"
            >
              字幕
            </button>
            <button
              type="button"
              className="secondary sm"
              disabled={sequenceBusy || sequence.length < 2}
              onClick={onEstimateSequence}
              title="按整帧序列栅格预估成片时长"
            >
              预估时长
            </button>
            <button
              type="button"
              className="secondary sm"
              disabled={sequenceBusy || sequence.length < 2}
              onClick={onSubmitSequence}
              title="提交多片段串联方案，等待人工审批后渲染"
            >
              {sequenceBusy ? "提交中…" : `提交序列 (${sequence.length} 段)`}
            </button>
            <button
              type="button"
              className="secondary sm"
              disabled={sequenceBusy}
              onClick={onClearSequence}
            >
              清空
            </button>
          </div>
          {sequenceError && (
            <span className="ave-seq-error" role="alert">
              {sequenceError}
            </span>
          )}
        </div>
      )}

      {sequence.length > 0 && sequenceRangesOpen && (
        <div className="ave-seq-caption-row" aria-label="序列区间" data-testid="sequence-ranges">
          <span className="ave-seq-caption-mode">区间</span>
          <div className="ave-seq-caption-list">
            {sequence.map((entry, index) => (
              <label key={entry.clip.id} className="ave-seq-caption-item">
                <span className="ave-seq-caption-index">{index + 1}</span>
                {entry.still ? (
                  // A still has no in-point: it has one picture, and every segment
                  // cut out of it holds that picture from zero. Saying so is more
                  // honest than offering a field the renderer ignores.
                  <span
                    className="ave-badge"
                    title="静态图没有入点：整段都从同一张画面开始，时长即为画面停留时间"
                  >
                    静帧
                  </span>
                ) : (
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    aria-label={`第 ${index + 1} 段入点`}
                    key={`in-${entry.clip.id}-${rangeSeconds(entry.clip.range.start)}`}
                    defaultValue={Number(rangeSeconds(entry.clip.range.start))}
                    title="源素材入点（秒）"
                    style={{ width: 64 }}
                    onBlur={(e) => {
                      const value = e.target.value;
                      if (value && value !== rangeSeconds(entry.clip.range.start)) {
                        onSequenceRangeChange(entry.clip.id, { start: value });
                      }
                    }}
                  />
                )}
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  aria-label={`第 ${index + 1} 段时长`}
                  key={`dur-${entry.clip.id}-${rangeSeconds(entry.clip.range.duration)}`}
                  defaultValue={Number(rangeSeconds(entry.clip.range.duration))}
                  title="片段时长（秒）"
                  style={{ width: 64 }}
                  onBlur={(e) => {
                    const value = e.target.value;
                    if (value && value !== rangeSeconds(entry.clip.range.duration)) {
                      onSequenceRangeChange(entry.clip.id, { duration: value });
                    }
                  }}
                />
                <select
                  className="ave-seq-framing"
                  aria-label={`第 ${index + 1} 段画幅`}
                  value={entry.clip.framing?.aspect ?? "source"}
                  title="画幅：居中裁到目标比例（crop），交片时以裁剪后的尺寸输出"
                  onChange={(e) =>
                    onSequenceFramingChange(entry.clip.id, e.target.value as SequenceFrameAspect)
                  }
                >
                  <option value="source">{SEQUENCE_ASPECT_LABEL.source}</option>
                  <option value="9:16">{SEQUENCE_ASPECT_LABEL["9:16"]}</option>
                  <option value="1:1">{SEQUENCE_ASPECT_LABEL["1:1"]}</option>
                  <option value="4:5">{SEQUENCE_ASPECT_LABEL["4:5"]}</option>
                </select>
                <button
                  type="button"
                  className={`ave-seq-rotate ${(entry.clip.framing?.rotation ?? "0") !== "0" ? "on" : ""}`}
                  aria-label={`旋转序列第 ${index + 1} 段`}
                  title="顺时针旋转 90°（transpose，无损；再点继续 180°/270°/0°）"
                  onClick={() => onCycleSequenceRotation(entry.clip.id)}
                >
                  {`${entry.clip.framing?.rotation ?? "0"}°`}
                </button>
                {!entry.still && (
                  <button
                    type="button"
                    className={`ave-seq-rotate ${entry.clip.reverse ? "on" : ""}`}
                    aria-label={`反向序列第 ${index + 1} 段`}
                    aria-pressed={entry.clip.reverse === true}
                    title="倒放这一段：画面与声音都从素材窗口的末尾往回走（静帧没有时间轴，不提供）"
                    onClick={() => onToggleSequenceReverse(entry.clip.id)}
                  >
                    ⇄
                  </button>
                )}
                {!entry.still && (
                  <button
                    type="button"
                    className={`ave-seq-rotate ${entry.clip.hold ? "on" : ""}`}
                    aria-label={`定格序列第 ${index + 1} 段`}
                    aria-pressed={entry.clip.hold === true}
                    title="定格（FilmCraft 的 Frame Hold）：这一段画面停在入点那一帧，声音照常走完；倒放/变速的片段要先取消"
                    onClick={() => onToggleSequenceHold(entry.clip.id)}
                  >
                    ❄
                  </button>
                )}
                {index > 0 && (
                  <select
                    className="ave-seq-framing"
                    aria-label={`第 ${index + 1} 段前转场`}
                    value={
                      entry.clip.transitionIn === undefined
                        ? "follow"
                        : entry.clip.transitionIn === false
                          ? "hard"
                          : entry.clip.transitionIn
                    }
                    title="本段与前一段之间的转场：跟随序列带 / 硬切 / 本处单独指定种类；时长可在右侧单独写"
                    onChange={(e) =>
                      onSequenceTransitionInChange(
                        entry.clip.id,
                        e.target.value as "follow" | "hard" | SequenceTransitionKind,
                      )
                    }
                  >
                    <option value="follow">转场 跟随</option>
                    <option value="hard">转场 硬切</option>
                    <option value="crossfade">转场 {SEQUENCE_TRANSITION_LABEL.crossfade}</option>
                    <option value="fade">转场 {SEQUENCE_TRANSITION_LABEL.fade}</option>
                  </select>
                )}
                {index > 0 && entry.clip.transitionIn !== false && (
                  // The cut's own length. FilmCraft stores `duration` on each
                  // `Transition`, so a slow dissolve can sit next to a quick one.
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    aria-label={`第 ${index + 1} 段转场时长`}
                    key={`trlen-${entry.clip.id}-${entry.clip.transitionLength ?? ""}`}
                    defaultValue={entry.clip.transitionLength ?? ""}
                    placeholder={`跟随 ${secondsToCleanString(transitionLabelSeconds, 2)}`}
                    title="本剪辑点的转场时长（秒）：留空则跟随序列带；提交时向下对齐帧栅格，并夹到两侧片段各一半以内"
                    style={{ width: 88 }}
                    onBlur={(e) => onSequenceTransitionLengthChange(entry.clip.id, e.target.value)}
                  />
                )}
              </label>
            ))}
          </div>
        </div>
      )}

      {sequence.length > 0 && sequenceFadesOpen && (
        <div className="ave-seq-caption-row" aria-label="序列淡化" data-testid="sequence-fades">
          <span className="ave-seq-caption-mode">淡化</span>
          <div className="ave-seq-caption-list">
            {sequence.map((entry, index) => {
              const fade = resolveSequenceFade(entry, sequenceRate);
              const label = (value: Rational) => `${secondsToCleanString(rationalToSeconds(value), 2)}s`;
              return (
                <label key={entry.clip.id} className="ave-seq-caption-item">
                  <span className="ave-seq-caption-index">{index + 1}</span>
                  <button
                    type="button"
                    className={`ave-seq-gain ${fade.inSec.num !== "0" ? "on" : ""}`}
                    aria-label={`第 ${index + 1} 段淡入`}
                    title="淡入：黑场进入本段（画面 fade in + 声音 afade in），点击循环 0 → 0.2 → 0.5 → 1s"
                    onClick={() => onCycleSequenceFade(entry.clip.id, "in")}
                  >
                    入 {label(fade.inSec)}
                  </button>
                  <button
                    type="button"
                    className={`ave-seq-gain ${fade.outSec.num !== "0" ? "on" : ""}`}
                    aria-label={`第 ${index + 1} 段淡出`}
                    title="淡出：本段收进黑场（画面 fade out + 声音 afade out），点击循环 0 → 0.2 → 0.5 → 1s"
                    onClick={() => onCycleSequenceFade(entry.clip.id, "out")}
                  >
                    出 {label(fade.outSec)}
                  </button>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {sequence.length > 0 && sequenceCaptionsOpen && (
        <div className="ave-seq-caption-row" aria-label="序列字幕">
          <label className="ave-seq-caption-mode">
            字幕
            <select
              aria-label="字幕模式"
              value={sequenceCaptionMode}
              onChange={(e) => onSequenceCaptionModeChange(e.target.value as SequenceCaptionMode)}
            >
              <option value="metadata">侧车 mov_text</option>
              <option value="burn-in" disabled={!burnInSubtitles}>
                烧录{burnInSubtitles ? "" : "（缺少字体）"}
              </option>
            </select>
          </label>
          <label className="ave-seq-caption-mode">
            位置
            <select
              aria-label="字幕位置"
              value={sequenceCaptionStyle.anchor}
              disabled={sequenceCaptionMode !== "burn-in"}
              title="烧录字幕在画面中的垂直位置"
              onChange={(e) =>
                onSequenceCaptionStyleChange({
                  ...sequenceCaptionStyle,
                  anchor: e.target.value as SequenceCaptionStyle["anchor"],
                })
              }
            >
              <option value="bottom">底部</option>
              <option value="top">顶部</option>
            </select>
          </label>
          <label className="ave-seq-caption-mode">
            字号
            <select
              aria-label="字幕字号"
              value={sequenceCaptionStyle.size}
              disabled={sequenceCaptionMode !== "burn-in"}
              title="烧录字幕的字号档位（随成片高度等比缩放）"
              onChange={(e) =>
                onSequenceCaptionStyleChange({
                  ...sequenceCaptionStyle,
                  size: e.target.value as SequenceCaptionStyle["size"],
                })
              }
            >
              <option value="small">小</option>
              <option value="medium">中</option>
              <option value="large">大</option>
            </select>
          </label>
          <label className="ave-seq-caption-mode">
            颜色
            <select
              aria-label="字幕颜色"
              value={sequenceCaptionStyle.color ?? "white"}
              disabled={sequenceCaptionMode !== "burn-in"}
              title="烧录字幕的文字颜色：白（默认）/ 黄 / 黑，对应 ASS 的 PrimaryColour"
              onChange={(e) =>
                onSequenceCaptionStyleChange({
                  ...sequenceCaptionStyle,
                  color: e.target.value as SequenceCaptionStyle["color"],
                })
              }
            >
              <option value="white">白</option>
              <option value="yellow">黄</option>
              <option value="black">黑</option>
            </select>
          </label>
          <label className="ave-seq-caption-mode">
            描边
            <select
              aria-label="字幕描边"
              value={sequenceCaptionStyle.outline ?? "thin"}
              disabled={sequenceCaptionMode !== "burn-in"}
              title="烧录字幕的描边宽度：无 / 细（默认，1 单位）/ 粗（3 单位），对应 ASS 的 Outline"
              onChange={(e) =>
                onSequenceCaptionStyleChange({
                  ...sequenceCaptionStyle,
                  outline: e.target.value as SequenceCaptionStyle["outline"],
                })
              }
            >
              <option value="none">无</option>
              <option value="thin">细</option>
              <option value="thick">粗</option>
            </select>
          </label>
          <label className="ave-seq-caption-mode">
            底色
            <select
              aria-label="字幕底色"
              value={sequenceCaptionStyle.background ?? "none"}
              disabled={sequenceCaptionMode !== "burn-in"}
              title="烧录字幕的底色：无色 / 75% 黑色色块（FilmCraft 的 background，对应 ASS 的 BorderStyle 3；开了色块就不再用文字描边）"
              onChange={(e) =>
                onSequenceCaptionStyleChange({
                  ...sequenceCaptionStyle,
                  background: e.target.value as SequenceCaptionStyle["background"],
                })
              }
            >
              <option value="none">无色</option>
              <option value="box">黑底</option>
            </select>
          </label>
          <div className="ave-seq-caption-list" data-testid="sequence-caption-lines">
            {sequence.map((entry, index) => {
              const lines = entry.clip.captions ?? [];
              // An empty row still draws one blank line: the operator starts a cue
              // by typing, the way a caption track starts as an empty lane.
              const rows = lines.length > 0 ? lines : [{ text: "" }];
              return (
                <div
                  key={entry.clip.id}
                  className="ave-seq-caption-item"
                  data-testid={`sequence-caption-${index + 1}`}
                >
                  <span className="ave-seq-caption-index">{index + 1}</span>
                  {rows.map((line, lineIndex) => (
                    <div key={`${entry.clip.id}:${lineIndex}`} className="ave-seq-caption-line">
                      <input
                        type="text"
                        aria-label={`第 ${index + 1} 段第 ${lineIndex + 1} 句文本`}
                        placeholder={`第 ${lineIndex + 1} 句`}
                        maxLength={120}
                        defaultValue={line.text}
                        onChange={(e) =>
                          onSequenceCaptionChange(entry.clip.id, lineIndex, { text: e.target.value })
                        }
                      />
                      {/* Windows are measured from this clip's program start, like
                          FilmCraft's cue range on the sequence timeline. */}
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        className="ave-seq-caption-time"
                        aria-label={`第 ${index + 1} 段第 ${lineIndex + 1} 句起点`}
                        placeholder="0"
                        title="本句起点（相对本段成片起点的秒数，留空为本段首帧）"
                        defaultValue={line.fromSec ?? ""}
                        onBlur={(e) =>
                          onSequenceCaptionChange(entry.clip.id, lineIndex, {
                            fromSec: e.target.value,
                          })
                        }
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        className="ave-seq-caption-time"
                        aria-label={`第 ${index + 1} 段第 ${lineIndex + 1} 句终点`}
                        placeholder="段尾"
                        title="本句终点（秒；留空为本段尾帧，填大于本段时长的秒数即可跨过剪辑点继续显示）"
                        defaultValue={line.toSec ?? ""}
                        onBlur={(e) =>
                          onSequenceCaptionChange(entry.clip.id, lineIndex, {
                            toSec: e.target.value,
                          })
                        }
                      />
                      {lineIndex < lines.length && (
                        <button
                          type="button"
                          className="ave-seq-remove"
                          aria-label={`删除第 ${index + 1} 段第 ${lineIndex + 1} 句`}
                          onClick={() => onRemoveSequenceCaption(entry.clip.id, lineIndex)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    className="ave-seq-add"
                    aria-label={`第 ${index + 1} 段加一句`}
                    onClick={() => onAddSequenceCaption(entry.clip.id)}
                  >
                    +句
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="ave-timeline-grid">
        <div className="ave-track-headers">
          <div className="ave-ruler-corner">
            <span>{fps} FPS</span>
            <span>{markers.length}M</span>
          </div>
          <div className="ave-track-head">
            <span className="ave-track-tag">V1</span>
            <div className="ave-track-controls">
              <button
                type="button"
                className={`ave-track-btn ${v1Visible ? "on" : ""}`}
                aria-pressed={v1Visible}
                onClick={onToggleV1Visible}
                title="切换 V1 视频轨可见性"
              >
                显
              </button>
              <button
                type="button"
                className={`ave-track-btn ${v1Locked ? "warn" : ""}`}
                aria-pressed={v1Locked}
                aria-label="锁定 V1 轨道"
                onClick={onToggleV1Locked}
                title="锁定 V1：拒绝拖动裁剪与序列带的所有编辑（FilmCraft 的 Track.locked）"
              >
                {v1Locked ? "锁" : "解"}
              </button>
            </div>
          </div>
          <div className="ave-track-head">
            <span className="ave-track-tag audio">A1</span>
            <div className="ave-track-controls">
              <button
                type="button"
                className={`ave-track-btn ${a1Muted ? "warn" : ""}`}
                aria-label="A1 静音"
                aria-pressed={a1Muted}
                onClick={onToggleA1Muted}
                title="A1 音轨静音 (Mute)：写入计划的 audioTrackOperations，渲染时作用于混合后的整条节目音轨"
              >
                M
              </button>
              <button
                type="button"
                className={`ave-track-btn ${a1Solo ? "on" : ""}`}
                aria-label="A1 独奏"
                aria-pressed={a1Solo}
                disabled
                onClick={onToggleA1Solo}
                title="独奏需要第二条音轨：当前项目只有 A1，独占与否听感相同，因此按不可用来表达，而不是假装生效"
              >
                S
              </button>
              <button
                type="button"
                className={`ave-track-btn ${a1GainMilli !== "0" ? "on" : ""}`}
                aria-label="A1 推子"
                onClick={onCycleA1Gain}
                title="A1 推子：0 / −6 / −12 / −24 dB，写入 audioTrackOperations 并作用于混合后的整条节目音轨"
              >
                {`${formatGainDb(a1GainMilli)}dB`}
              </button>
            </div>
          </div>
          <div className="ave-track-head">
            <span className="ave-track-tag fx">FX</span>
            <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>对象掩码</span>
          </div>
        </div>

        <div
          className="ave-tracks-canvas"
          onWheel={(e) => {
            if (e.altKey) {
              e.preventDefault();
              const factor = e.deltaY < 0 ? 1.25 : 0.8;
              onZoomChange(Math.max(1, Math.min(6, Number((zoom * factor).toFixed(2)))));
            }
          }}
        >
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
            {/* 3px FilmCraft Render Status Bar */}
            <div className={`ave-render-bar ${renderBarState}`} aria-hidden="true" />

            {/* Playhead indicator */}
            <div className="ave-playhead" style={{ left: pct(playheadSec) }} aria-hidden="true" />

            {/* Live Snap Guide */}
            {snapGuideSec !== null && (
              <div className="ave-snap-line" style={{ left: pct(snapGuideSec) }} aria-hidden="true" />
            )}

            {/* Timecode ruler */}
            <div
              className="ave-ruler"
              role="slider"
              aria-label="时间线播放头"
              aria-valuemin={0}
              aria-valuemax={Number(totalSec.toFixed(2))}
              aria-valuenow={Number(playheadSec.toFixed(2))}
              tabIndex={0}
              onClick={(e) => {
                const sec = applySnap(clientXToSeconds(e.clientX));
                setSnapGuideSec(null);
                onSeek(sec);
              }}
            >
              <RulerMarks
                ticks={ticks}
                cuts={sceneCuts?.cuts ?? EMPTY_CUTS}
                markers={markers}
                totalSec={totalSec}
                onSeek={seekStable}
              />
            </div>

            {/* V1 Video Track */}
            <div className={`ave-track-lane ${v1Visible ? "" : "dimmed"}`}>
              {selectedAsset ? (
                <>
                  <div
                    className="ave-clip-bar"
                    title={`${selectedAsset.displayName} · ${secondsToCleanString(totalSec, 2)}s`}
                  />
                  <div
                    className={`ave-trim-window ${v1Locked ? "locked" : ""}`}
                    style={{
                      left: pct(parsedStart),
                      width: `${Math.max(1.5, Math.min(100, (parsedDur / totalSec) * 100))}%`,
                    }}
                    title={
                      v1Locked
                        ? "V1 轨道已锁定"
                        : "拖动中段整体平移选区，拖动左右边缘调整入出点（拖动中按 Esc 取消）"
                    }
                    onPointerDown={(e) => startTrimDrag("slide", e)}
                  >
                    <div
                      className="ave-trim-handle left"
                      role="separator"
                      aria-label="拖动调整入点"
                      onPointerDown={(e) => startTrimDrag("in", e)}
                    />
                    <div className="ave-clip-label">
                      {selectedAsset.displayName} · {secondsToCleanString(parsedDur, 2)}s
                    </div>
                    <div
                      className="ave-trim-handle right"
                      role="separator"
                      aria-label="拖动调整出点"
                      onPointerDown={(e) => startTrimDrag("out", e)}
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
            <div className={`ave-track-lane ${a1Muted ? "dimmed" : ""}`}>
              <WaveformLayer
                bars={waveformBars}
                selected={Boolean(selectedAsset)}
                audioCodec={info?.audioCodec ?? null}
                analyzingMedia={analyzingMedia}
                onAnalyzeWaveform={analyzeWaveformStable}
              />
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
