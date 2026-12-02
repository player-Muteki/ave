import { useEffect, useMemo, useState, type RefObject } from "react";
import type {
  AssetMetadata,
  EstimateTimelineResult,
  ProjectSnapshot,
  SourceAsset,
} from "@ave/contracts";
import type { AveClient } from "@ave/client-sdk";
import type { LocalAgentMessage } from "./components/AgentDock.js";
import { nextReqId } from "./request-id.js";
import {
  DEFAULT_SEQUENCE_CAPTION_STYLE,
  type SequenceCaptionMode,
  type SequenceCaptionStyle,
  type SequenceClip,
  type SequenceOverlay,
  type SequenceTransitionChoice,
  type SequenceTransitionKind,
  describeSequenceHistory,
  emptySequenceEditHistory,
  recordSequenceEdit,
  redoSequenceEdit,
  undoSequenceEdit,
  type SequenceEditHistory,
  audioChannelsFor,
  audioCurveFor,
  bitrateCapFor,
  buildSequenceDraft,
  captionSidecarFor,
  describeSequence,
  dissolvedProgramSeconds,
  formatError,
  h264LevelFor,
  isStillAsset,
  keyframeSecondsFor,
  moveSequenceClip,
  nextSequenceGain,
  nextSequenceSpeed,
  outputFrameFor,
  outputLoudnessFor,
  outputMediaFor,
  outputQualityFor,
  outputRateFor,
  outputScalingFor,
  parseTransitionSeconds,
  pixelAspectFor,
  planSequenceCuts,
  rationalToSeconds,
  razorSequence,
  secondsToCleanString,
  sequenceClipFromResolved,
  sequenceDeliveryRange,
  sequenceMarkedRange,
  sequenceRateFor,
  updateSequenceRange as changeSequenceRange,
  readTrimRange,
  nextFadeSeconds,
  MAX_SEQUENCE_CAPTION_LINES,
  type SequenceCaptionLine,
  sequenceSourceRequest,
  stillClipRange,
  transitionLengthFrames,
} from "./workbench-state.js";

/**
 * The sequence band's own state: the clip list and its undo history, the
 * authoring knobs the band and the delivery strip read, and the step-naming
 * mutation point (`editSequence`) every clip edit has to go through.
 *
 * It lives here rather than in `App` because it is one subject: the band, the
 * delivery strip and the plan builder all read the same knobs, and keeping them
 * in the page component made a 90-field prop wall out of them. `App` still owns
 * the wiring (who submits, who reports); this module owns the state.
 */
export interface SequenceEditorDeps {
  /** FilmCraft's `Track.locked`: every clip edit is refused while it is on. */
  v1Locked: boolean;
  /** Status line writer, so an undo can say what it undid. */
  setStatus: (message: string) => void;
  /** Agent stream writer: a submitted sequence is also reported in the dock. */
  pushMessage: (role: LocalAgentMessage["role"], text: string) => void;
  /** The project whose assets the band resolves against. */
  snapshot: ProjectSnapshot | null;
  /** Live daemon connection; the band submits and estimates through it. */
  clientRef: RefObject<AveClient | null>;
  /** Probed metadata per asset, filled in as the band resolves clips. */
  assetMetadata: Record<string, AssetMetadata>;
  setAssetMetadata: (
    update: (prev: Record<string, AssetMetadata>) => Record<string, AssetMetadata>,
  ) => void;
  /** Timeline estimate the daemon returns for an approved-shaped draft. */
  setTimelineEstimate: (estimate: EstimateTimelineResult | null) => void;
  /** Which project the page is on, so a late reply does not land on another one. */
  selectedProject: RefObject<string>;
  /**
   * Bumped every time the page switches project. A reply that started before the
   * switch must not write this project's state into the next one — `selectedProject`
   * alone cannot tell two visits to the same project apart.
   */
  projectSelection: RefObject<number>;
  refreshProject: (projectId: string) => Promise<void>;
  /** The asset the source monitor has selected — what "加入序列" appends. */
  selectedAssetId: string;
  /** The source monitor's typed trim window, used for a new clip's own window. */
  startSec: string;
  durSec: string;
  /** The composer's intent text; a sequence plan names itself when it is empty. */
  trimIntent: string;
}

export function useSequenceEditor(deps: SequenceEditorDeps) {
  const {
    v1Locked,
    setStatus,
    pushMessage,
    snapshot,
    clientRef,
    assetMetadata,
    setAssetMetadata,
    setTimelineEstimate,
    selectedProject,
    projectSelection,
    refreshProject,
    selectedAssetId,
    startSec,
    durSec,
    trimIntent,
  } = deps;
    // The clip list and its undo history move together: every edit is a step the
    // band can name ("移除第 2 段"), like FilmCraft's History panel.
    const [sequenceEdits, setSequenceEdits] = useState<{
      clips: SequenceClip[];
      history: SequenceEditHistory;
    }>(() => ({ clips: [], history: emptySequenceEditHistory() }));
    const sequence = sequenceEdits.clips;

  /** The selected asset, resolved the same way the page resolves it. */
  const selectedAsset: SourceAsset | undefined =
    snapshot?.assets.find((asset) => asset.assetId === selectedAssetId) ?? snapshot?.assets[0];

    /** 1-based slot of a clip in the band, for the labels an undo step carries. */
    const sequenceIndexOf = (id: string) => sequence.findIndex((clip) => clip.id === id) + 1;

    /**
     * The band's only mutation point. Every clip edit lands here so the step that
     * made it is named and undoable; the label is what the undo button reads back
     * ("撤销：移除第 2 段"). `mergeKey` folds a continuous gesture (typing a length)
     * into one step instead of one per keystroke.
     */
    const editSequence = (
      label: string,
      next: SequenceClip[] | ((prev: SequenceClip[]) => SequenceClip[]),
      mergeKey?: string,
    ) => {
      // FilmCraft's `Track.locked`: every edit on a locked track is refused, and the
      // refusal belongs at the track, not at each button. Undo/redo stay allowed —
      // they restore a snapshot instead of editing the track.
      if (v1Locked) {
        setSequenceLockNotice("V1 已锁定：先解锁（时间轴左侧「锁」）才能修改序列。");
        return;
      }
      setSequenceLockNotice("");
      setSequenceEdits((prev) => {
        const clips = typeof next === "function" ? next(prev.clips) : next;
        return {
          clips,
          history: recordSequenceEdit(prev.history, prev.clips, clips, label, mergeKey),
        };
      });
    };

    const sequenceHistoryInfo = describeSequenceHistory(sequenceEdits.history);

    const undoSequence = () => {
      const move = undoSequenceEdit(sequenceEdits.history, sequenceEdits.clips);
      if (!move) return;
      setSequenceEdits({ clips: move.clips, history: move.history });
      setSequenceError("");
      setStatus(`已撤销：${move.label}`);
    };

    const redoSequence = () => {
      const move = redoSequenceEdit(sequenceEdits.history, sequenceEdits.clips);
      if (!move) return;
      setSequenceEdits({ clips: move.clips, history: move.history });
      setSequenceError("");
      setStatus(`已重做：${move.label}`);
    };
    const [sequenceError, setSequenceError] = useState("");
    // A refused edit while V1 is locked gets its own slot: every handler clears
    // `sequenceError` after an edit, which is exactly what would wipe the reason.
    const [sequenceLockNotice, setSequenceLockNotice] = useState("");
    const [sequenceBusy, setSequenceBusy] = useState(false);
    // 0.4 s is a whole frame count on 25/30 fps and stays inside any 0.8 s+ clip.
    const [sequenceTransition, setSequenceTransition] = useState<SequenceTransitionChoice>("crossfade");
    const [sequenceTransitionSeconds, setSequenceTransitionSeconds] = useState("0.4");
    // Delivery frame: "source" keeps the daemon default (the main-track geometry).
    const [sequenceOutputFrame, setSequenceOutputFrame] = useState("source");
    // Encoder tier for the final render; "default" keeps the daemon's own default.
    const [sequenceQuality, setSequenceQuality] = useState("default");
    // FilmCraft's `LoudnessNormalization`: `off` keeps the mix as edited.
    const [sequenceOutputLoudness, setSequenceOutputLoudness] = useState("off");
    // FilmCraft's `caption_sidecar`: the cue list as its own file next to the media.
    const [sequenceCaptionSidecar, setSequenceCaptionSidecar] = useState("none");
    // FilmCraft's `keyframe_distance`, authored in seconds and converted at delivery.
    const [sequenceKeyframe, setSequenceKeyframe] = useState("auto");
    const [sequenceBitrateCap, setSequenceBitrateCap] = useState("auto");
    const [sequenceIntraOnly, setSequenceIntraOnly] = useState(false);
    const [sequenceTransitionAudio, setSequenceTransitionAudio] = useState("constantGain");
    const [sequencePixelAspect, setSequencePixelAspect] = useState("auto");
    const [sequenceAudioChannels, setSequenceAudioChannels] = useState("mix");
    const [sequenceH264Level, setSequenceH264Level] = useState("auto");
    // How the picture fills the authored delivery frame; "fit" is the daemon default.
    const [sequenceOutputScaling, setSequenceOutputScaling] = useState("fit");
    // Whether the delivery carries sound (FilmCraft's `include_audio`). On by default:
    // a silent file is a choice, not an accident of an empty audio track.
    const [sequenceAudio, setSequenceAudio] = useState(true);
    // The rate the file is encoded at (FilmCraft's `ExportSettings.frame_rate`).
    // "grid" keeps the program's own rate, which is what every earlier plan did.
    const [sequenceDeliveryRate, setSequenceDeliveryRate] = useState("grid");
    // What the file is (FilmCraft's `Format::is_audio_only()`): "video" writes a
    // picture, "audio" writes sound only.
    const [sequenceOutputMedia, setSequenceOutputMedia] = useState("video");
    // Delivered slice of the program, as typed: empty means "the whole program"
    // (FilmCraft's `ExportSettings.range` defaults the same way).
    const [sequenceRangeStart, setSequenceRangeStart] = useState("");
    const [sequenceRangeLength, setSequenceRangeLength] = useState("");
    // The authored frame grid (FilmCraft's Sequence Settings ▸ Timebase); "source"
    // follows the footage, which is what every sequence used to do implicitly.
    const [sequenceFrameRate, setSequenceFrameRate] = useState("source");
    // Picture-in-picture lives on the overlay track (v2): one clip, one corner.
    const [sequenceOverlay, setSequenceOverlay] = useState<SequenceOverlay | null>(null);
    const [sequenceRangesOpen, setSequenceRangesOpen] = useState(false);
    const [sequenceFadesOpen, setSequenceFadesOpen] = useState(false);
    // Razor position on the *program* clock (the band's own time axis, not the
    // source preview's playhead).
    const [sequenceRazorSec, setSequenceRazorSec] = useState("1");
    // FilmCraft's `Sequence.mark_in` / `mark_out`, on the same program clock. They
    // are the delivery range whenever the range fields are empty.
    const [sequenceMarkIn, setSequenceMarkIn] = useState<number | null>(null);
    const [sequenceMarkOut, setSequenceMarkOut] = useState<number | null>(null);
    const [sequenceCaptionsOpen, setSequenceCaptionsOpen] = useState(false);
    const [sequenceCaptionMode, setSequenceCaptionMode] = useState<SequenceCaptionMode>("metadata");
    const [sequenceCaptionStyle, setSequenceCaptionStyle] = useState<SequenceCaptionStyle>(
      DEFAULT_SEQUENCE_CAPTION_STYLE,
    );
    const [a1Muted, setA1Muted] = useState(false);
    // A1 strip fader; it reaches the plan as a track-level operation, not per clip.
    const [a1GainMilli, setA1GainMilli] = useState("0");
    const [a1Solo, setA1Solo] = useState(false);

  // The sequence is the workbench's multi-clip concatenation: each entry keeps the
  // source window the user picked, and describeSequence lays them on the first
  // clip's frame grid so the record ranges the daemon validates are exact.
  const authoredSequenceRate = useMemo(() => {
    try {
      return sequenceRateFor(sequenceFrameRate);
    } catch {
      return null;
    }
  }, [sequenceFrameRate]);

  const sequenceView = useMemo(() => {
    if (!snapshot || sequence.length === 0) {
      return {
        error: "",
        view: { rate: null, clips: [], totalSec: 0, totalDuration: { num: "0", den: "1" } },
      };
    }
    try {
      return { error: "", view: describeSequence(snapshot, sequence, authoredSequenceRate) };
    } catch (err) {
      return {
        error: formatError(err),
        view: { rate: null, clips: [], totalSec: 0, totalDuration: { num: "0", den: "1" } },
      };
    }
  }, [snapshot, sequence, authoredSequenceRate]);

  // The dissolved program: what the transitions leave of the record sum. The
  // band's cursor and the In/Out marks are both measured on this clock.
  const sequenceProgramSec = useMemo(() => {
    if (sequenceTransition === "none" || !sequenceView.view.rate) {
      return sequenceView.view.totalSec;
    }
    try {
      const bandFrames = transitionLengthFrames(
        sequenceTransitionSeconds,
        0n,
        sequenceView.view.rate,
      );
      const cuts = planSequenceCuts(
        sequenceView.view.clips,
        sequenceView.view.rate,
        sequenceTransition,
        bandFrames,
      );
      return dissolvedProgramSeconds(sequenceView.view.totalSec, cuts);
    } catch {
      return sequenceView.view.totalSec;
    }
  }, [sequenceTransition, sequenceTransitionSeconds, sequenceView.view]);

  // The delivered slice, floored to the grid: `undefined` means the whole program,
  // and a malformed pair keeps the plan whole instead of guessing.
  const sequenceTypedRange = useMemo(() => {
    try {
      return sequenceDeliveryRange(sequenceRangeStart, sequenceRangeLength, sequenceView.view.rate);
    } catch {
      return undefined;
    }
  }, [sequenceRangeStart, sequenceRangeLength, sequenceView.view.rate]);

  // FilmCraft's precedence: a typed range wins, then the sequence's In/Out marks,
  // then the whole program. A refused mark pair says why and delivers nothing.
  const sequenceMarkedDelivery = useMemo(() => {
    try {
      return {
        range: sequenceMarkedRange(
          sequenceMarkIn,
          sequenceMarkOut,
          sequenceView.view.rate,
          sequenceProgramSec,
        ),
        error: "",
      };
    } catch (err) {
      return { range: undefined, error: formatError(err) };
    }
  }, [sequenceMarkIn, sequenceMarkOut, sequenceView.view.rate, sequenceProgramSec]);

  const sequenceRange = sequenceTypedRange ?? sequenceMarkedDelivery.range;
  const sequenceRangeSource = sequenceTypedRange
    ? "手填"
    : sequenceMarkedDelivery.range
      ? "入/出点"
      : "";

  const sequenceRangeSummary = useMemo(() => {
    if (!sequenceRange) return "";
    const from = secondsToCleanString(rationalToSeconds(sequenceRange.start), 2);
    const length = secondsToCleanString(rationalToSeconds(sequenceRange.duration), 2);
    return `${from}s 起 · ${length}s 长`;
  }, [sequenceRange]);

  // The marks are the band's own fields (FilmCraft keeps them on the Sequence),
  // so they survive clip edits and are only ever cut to the program on read.
  const markSequenceIn = () => {
    const at = Number(sequenceRazorSec);
    if (!Number.isFinite(at) || at < 0) {
      setSequenceError("入点位置必须是成片秒数（≥0）。");
      return;
    }
    if (sequenceMarkOut !== null && at >= sequenceMarkOut) {
      setSequenceError("入点要在出点之前：先把成片游标移到出点左边，再标入点。");
      return;
    }
    setSequenceMarkIn(at);
    setSequenceError("");
    setStatus(`成片入点已标在 ${secondsToCleanString(at, 2)}s`);
  };

  const markSequenceOut = () => {
    const at = Number(sequenceRazorSec);
    if (!Number.isFinite(at) || at < 0) {
      setSequenceError("出点位置必须是成片秒数（≥0）。");
      return;
    }
    if (sequenceMarkIn !== null && at <= sequenceMarkIn) {
      setSequenceError("出点要在入点之后：先把成片游标移到入点右边，再标出点。");
      return;
    }
    setSequenceMarkOut(at);
    setSequenceError("");
    setStatus(`成片出点已标在 ${secondsToCleanString(at, 2)}s`);
  };

  const clearSequenceMarks = () => {
    setSequenceMarkIn(null);
    setSequenceMarkOut(null);
    setSequenceError("");
    setStatus("已清除成片入点/出点");
  };

  // Marks belong to the band: an empty program has no range to mark, so
  // clearing (or removing the last clip) drops them instead of keeping a
  // delivery range that no longer exists.
  useEffect(() => {
    if (sequence.length > 0) return;
    if (sequenceMarkIn !== null) setSequenceMarkIn(null);
    if (sequenceMarkOut !== null) setSequenceMarkOut(null);
  }, [sequence.length, sequenceMarkIn, sequenceMarkOut]);

  const addSequenceClip = () => {
    if (!snapshot || !selectedAsset) return;
    try {
      // A still has no window of its own to trim: it is placed for the still
      // default duration on the grid the sequence is already on.
      const still = isStillAsset(selectedAsset);
      const next: SequenceClip = {
        id: nextReqId("seq"),
        assetId: selectedAsset.assetId,
        assetName: selectedAsset.displayName,
        range: still ? stillClipRange(sequenceView.view.rate) : readTrimRange(startSec, durSec),
      };
      const nextSequence = [...sequence, next];
      const view = describeSequence(snapshot, nextSequence);
      editSequence(`追加「${selectedAsset.displayName}」`, nextSequence);
      setSequenceError("");
      setStatus(
        still
          ? `已加入序列第 ${view.clips.length} 段静态图 · 停 ${secondsToCleanString(
              rationalToSeconds(view.clips[view.clips.length - 1]!.recordRange.duration),
              2,
            )} 秒（可在逐段改时长）`
          : `已加入序列第 ${view.clips.length} 段 · 序列总时长 ${secondsToCleanString(view.totalSec, 2)} 秒`,
      );
    } catch (err) {
      setSequenceError(formatError(err));
    }
  };

  const addSequenceOverlay = () => {
    if (!snapshot || !selectedAsset) return;
    try {
      setSequenceOverlay((prev) => ({
        clip: {
          id: prev?.clip.id ?? nextReqId("pip"),
          assetId: selectedAsset.assetId,
          assetName: selectedAsset.displayName,
          range: isStillAsset(selectedAsset)
            ? stillClipRange(sequenceView.view.rate)
            : readTrimRange(startSec, durSec),
        },
        corner: prev?.corner ?? "br",
        sizePercent: prev?.sizePercent ?? 33,
        start: prev?.start ?? "0",
      }));
      setSequenceError("");
      setStatus("画中画已加到 V2（右上/左下角与尺寸可在序列带调整）");
    } catch (err) {
      setSequenceError(formatError(err));
    }
  };

  const setSequenceOverlayStart = (value: string) => {
    setSequenceOverlay((prev) => (prev ? { ...prev, start: value } : prev));
  };

  const removeSequenceOverlay = () => {
    setSequenceOverlay(null);
    setSequenceError("");
  };

  const cycleSequenceFade = (id: string, which: "in" | "out") => {
    editSequence(
      `改第 ${sequenceIndexOf(id)} 段${which === "in" ? "淡入" : "淡出"}`,
      (prev) =>
        prev.map((clip) =>
          clip.id === id
            ? {
                ...clip,
                ...(which === "in"
                  ? { fadeIn: nextFadeSeconds(clip.fadeIn) }
                  : { fadeOut: nextFadeSeconds(clip.fadeOut) }),
              }
            : clip,
        ),
    );
    setSequenceError("");
  };

  /** `follow` = use the band's kind, `hard` = no transition, otherwise a kind. */
  const setSequenceTransitionIn = (id: string, choice: "follow" | "hard" | SequenceTransitionKind) => {
    editSequence(
      `改第 ${sequenceIndexOf(id)} 段转场`,
      (prev) =>
        prev.map((clip) =>
          clip.id === id
            ? { ...clip, transitionIn: choice === "follow" ? undefined : choice === "hard" ? false : choice }
            : clip,
        ),
    );
    setSequenceError("");
  };

  // The cut's own transition length: FilmCraft keeps `duration` on each
  // `Transition` asset, so one join can dissolve slower than the next. An empty
  // field means "follow the band", which is why it clears the override.
  const setSequenceTransitionLength = (id: string, value: string) => {
    editSequence(
      `改第 ${sequenceIndexOf(id)} 段转场时长`,
      (prev) =>
        prev.map((clip) =>
          clip.id === id
            ? { ...clip, transitionLength: value.trim() === "" ? undefined : value }
            : clip,
        ),
      `transition-length:${id}`,
    );
    setSequenceError("");
  };

  const splitSequenceAtTime = () => {
    if (!snapshot || sequence.length === 0) return;
    try {
      const at = Number(sequenceRazorSec);
      if (!Number.isFinite(at) || at <= 0) {
        setSequenceError("切开位置必须是正数（成片秒）。");
        return;
      }
      const result = razorSequence(
        snapshot,
        sequence,
        at,
        sequenceTransition === "none"
          ? null
          : { kind: sequenceTransition, duration: parseTransitionSeconds(sequenceTransitionSeconds) },
        authoredSequenceRate,
      );
      if (!result) {
        setSequenceError("把切开位置放在某个片段内部（剪辑点上已经是一条切缝）。");
        return;
      }
      editSequence(`切开第 ${result.index + 1} 段`, result.sequence);
      setSequenceError("");
      setStatus(`已在成片 ${secondsToCleanString(result.atSeconds, 2)}s 切开第 ${result.index + 1} 段`);
    } catch (err) {
      setSequenceError(formatError(err));
    }
  };

  const removeSequenceClip = (id: string) => {
    editSequence(`移除第 ${sequenceIndexOf(id)} 段`, (prev) =>
      prev.filter((clip) => clip.id !== id),
    );
    setSequenceError("");
  };

  const clearSequence = () => {
    editSequence("清空序列", []);
    setSequenceError("");
    setStatus("序列已清空");
  };

  const moveSequenceClipSlot = (id: string, delta: -1 | 1) => {
    editSequence(`${delta < 0 ? "前移" : "后移"}第 ${sequenceIndexOf(id)} 段`, (prev) =>
      moveSequenceClip(prev, id, delta),
    );
    setSequenceError("");
  };

  const toggleSequenceMute = (id: string) => {
    const muted = sequence.find((clip) => clip.id === id)?.muted === true;
    editSequence(`${muted ? "恢复" : "静音"}第 ${sequenceIndexOf(id)} 段声音`, (prev) =>
      prev.map((clip) => (clip.id === id ? { ...clip, muted: !clip.muted } : clip)),
    );
    setSequenceError("");
  };

  const updateSequenceRange = (id: string, patch: { start?: string; duration?: string }) => {
    try {
      const next = sequence.map((clip) => (clip.id === id ? changeSequenceRange(clip, patch) : clip));
      editSequence(`改第 ${sequenceIndexOf(id)} 段区间`, next, `range:${id}`);
      setSequenceError("");
    } catch (err) {
      setSequenceError(formatError(err));
    }
  };

  /**
   * Rewrite one clip's caption lines. A cue list is a list, not a field, so every
   * gesture (typing words, moving an edge, adding or deleting a line) goes through
   * here and lands as one named, undoable step.
   */
  const writeSequenceCaptionLines = (
    id: string,
    lines: SequenceCaptionLine[],
    label: string,
    mergeKey?: string,
  ) => {
    editSequence(
      label,
      (prev) =>
        prev.map((clip) => (clip.id === id ? { ...clip, captions: lines } : clip)),
      mergeKey,
    );
    setSequenceError("");
  };

  const setSequenceCaption = (id: string, index: number, patch: Partial<SequenceCaptionLine>) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    const lines = [...(clip?.captions ?? [])];
    lines[index] = { ...(lines[index] ?? { text: "" }), ...patch };
    writeSequenceCaptionLines(
      id,
      lines,
      `改第 ${sequenceIndexOf(id)} 段第 ${index + 1} 句字幕`,
      `caption:${id}:${index}`,
    );
  };

  const addSequenceCaption = (id: string) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    const lines = [...(clip?.captions ?? [])];
    if (lines.length >= MAX_SEQUENCE_CAPTION_LINES) {
      setSequenceError(
        `第 ${sequenceIndexOf(id)} 段已有 ${lines.length} 句字幕，一段最多 ${MAX_SEQUENCE_CAPTION_LINES} 句。`,
      );
      return;
    }
    writeSequenceCaptionLines(id, [...lines, { text: "" }], `给第 ${sequenceIndexOf(id)} 段加一句字幕`);
  };

  const removeSequenceCaption = (id: string, index: number) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    const lines = [...(clip?.captions ?? [])];
    if (index < 0 || index >= lines.length) return;
    lines.splice(index, 1);
    writeSequenceCaptionLines(id, lines, `删第 ${sequenceIndexOf(id)} 段第 ${index + 1} 句字幕`);
  };

  const cycleSequenceGain = (id: string) => {
    editSequence(`改第 ${sequenceIndexOf(id)} 段增益`, (prev) =>
      prev.map((clip) =>
        clip.id === id ? { ...clip, gainMilli: nextSequenceGain(clip.gainMilli) } : clip,
      ),
    );
    setSequenceError("");
  };

  const toggleSequenceReverse = (id: string) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    if (clip?.hold && !clip.reverse) {
      setSequenceError("定格的片段不能倒放：先取消定格，再反向。");
      return;
    }
    editSequence(
      `改第 ${sequenceIndexOf(id)} 段反向`,
      (prev) =>
        prev.map((clip) =>
          clip.id === id ? { ...clip, reverse: clip.reverse ? undefined : true } : clip,
        ),
    );
    setSequenceError("");
  };

  // FilmCraft's Add Frame Hold: the picture freezes on the clip's first source
  // frame from there to its end. The sound keeps playing, which is why this is a
  // picture flag and not a mute: a frozen shot with its own ambience is a cut, not
  // a still.
  const toggleSequenceHold = (id: string) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    if (!clip) return;
    if (!clip.hold) {
      if (clip.reverse) {
        setSequenceError("倒放的片段不能定格：先取消反向，再定格。");
        return;
      }
      const speed = clip.speed ?? "1";
      if (speed !== "1") {
        setSequenceError("变速的片段不能定格：先把速度调回 1×，再定格。");
        return;
      }
      const asset = snapshot?.assets.find((candidate) => candidate.assetId === clip.assetId);
      if (asset && isStillAsset(asset)) {
        setSequenceError("静帧本身就是定格的一帧：不需要再定格。");
        return;
      }
    }
    editSequence(`改第 ${sequenceIndexOf(id)} 段定格`, (prev) =>
      prev.map((candidate) =>
        candidate.id === id ? { ...candidate, hold: candidate.hold ? undefined : true } : candidate,
      ),
    );
    setSequenceError("");
  };

  const cycleSequenceSpeed = (id: string) => {
    const clip = sequence.find((candidate) => candidate.id === id);
    if (clip?.hold && nextSequenceSpeed(clip.speed) !== "1") {
      setSequenceError("定格的片段不能变速：先取消定格，再改速度。");
      return;
    }
    try {
      editSequence(`改第 ${sequenceIndexOf(id)} 段速度`, (prev) =>
        prev.map((clip) => {
          if (clip.id !== id) return clip;
          const next = nextSequenceSpeed(clip.speed);
          return { ...clip, speed: next === "1" ? undefined : next };
        }),
      );
      setSequenceError("");
    } catch (err) {
      setSequenceError(formatError(err));
    }
  };

  const resolveSequence = async (client: AveClient, snap: ProjectSnapshot) => {
    const resolved: SequenceClip[] = [];
    for (const clip of sequence) {
      const asset = snap.assets.find((candidate) => candidate.assetId === clip.assetId);
      if (!asset) throw new Error(`序列片段「${clip.assetName}」的素材已不在项目中，请移除后重试。`);
      // A sped-up clip needs more media than its slot: ask for the source window it
      // actually reads, then turn the clamped answer back into a timeline length.
      const metadata = await client.call<AssetMetadata>("video.v1.get_asset_metadata", {
        requestId: nextReqId("seq-range"),
        projectId: snap.projectId,
        assetId: clip.assetId,
        requestedTrimRange: sequenceSourceRequest(clip),
      });
      if (metadata.contentHash !== asset.original.sha256 || !metadata.resolvedTrimRange) {
        throw new Error(`序列片段「${clip.assetName}」的素材时间已变化，请移除后重新加入。`);
      }
      setAssetMetadata((prev) => ({ ...prev, [clip.assetId]: metadata }));
      resolved.push(sequenceClipFromResolved(clip, metadata.resolvedTrimRange));
    }
    return resolved;
  };

  const handleEstimateSequence = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || sequence.length < 2 || sequenceBusy) return;
    const selection = projectSelection.current;
    setSequenceBusy(true);
    setSequenceError("");
    try {
      const resolved = await resolveSequence(client, snapshot);
      const draft = buildSequenceDraft(
        snapshot,
        resolved,
        `多片段串联序列（${resolved.length} 段）`,
        {
          transition:
            sequenceTransition === "none"
              ? null
              : {
                  kind: sequenceTransition,
                  duration: parseTransitionSeconds(sequenceTransitionSeconds),
                  audioCurve: audioCurveFor(sequenceTransitionAudio),
                },
          captions: sequenceCaptionsOpen
            ? { mode: sequenceCaptionMode, style: sequenceCaptionStyle }
            : null,
          outputFrame: outputFrameFor(sequenceOutputFrame),
          quality: outputQualityFor(sequenceQuality),
          loudness: outputLoudnessFor(sequenceOutputLoudness),
          captionSidecar: captionSidecarFor(sequenceCaptionSidecar),
          keyframeSeconds: keyframeSecondsFor(sequenceKeyframe),
          maxBitrateKbps: bitrateCapFor(sequenceBitrateCap),
          intraOnly: sequenceIntraOnly,
          pixelAspect: pixelAspectFor(sequencePixelAspect),
          h264Level: h264LevelFor(sequenceH264Level),
          scaling: outputScalingFor(sequenceOutputScaling),
          audio: sequenceAudio,
          channels: audioChannelsFor(sequenceAudioChannels),
          deliveryRate: outputRateFor(sequenceDeliveryRate),
          media: outputMediaFor(sequenceOutputMedia),
          rate: authoredSequenceRate,
          range: sequenceRange,
          overlay: sequenceOverlay,
          audioTrack: { gainMilli: a1GainMilli, mute: a1Muted },
        },
      );
      const view = describeSequence(snapshot, resolved, authoredSequenceRate);
      const est = await client.call<EstimateTimelineResult>("video.v1.estimate_timeline", {
        requestId: nextReqId("est-seq"),
        draft,
      });
      if (projectSelection.current !== selection) return;
      setTimelineEstimate(est);
      // The estimate is the program the daemon measured; when only a slice of it
      // is delivered, say so here instead of letting the number read as the file's
      // length. (FilmCraft shows the export range next to the timeline length too.)
      const delivered = sequenceRange
        ? `（交付 ${secondsToCleanString(rationalToSeconds(sequenceRange.duration), 2)} 秒）`
        : "";
      setStatus(
        `序列预估输出 ${est.effectiveMainDurationSeconds} 秒${delivered} · ${view.clips.length} 段 · ${secondsToCleanString(view.totalSec, 2)} 秒成片`,
      );
    } catch (err) {
      if (projectSelection.current === selection) setSequenceError(formatError(err));
    } finally {
      if (projectSelection.current === selection) setSequenceBusy(false);
    }
  };

  const draftFromSequence = (snapshot: ProjectSnapshot, resolved: SequenceClip[]) => {
    return buildSequenceDraft(
        snapshot,
        resolved,
        trimIntent.trim() || `多片段串联序列（${resolved.length} 段）`,
        {
          transition:
            sequenceTransition === "none"
              ? null
              : {
                  kind: sequenceTransition,
                  duration: parseTransitionSeconds(sequenceTransitionSeconds),
                  audioCurve: audioCurveFor(sequenceTransitionAudio),
                },
          captions: sequenceCaptionsOpen
            ? { mode: sequenceCaptionMode, style: sequenceCaptionStyle }
            : null,
          outputFrame: outputFrameFor(sequenceOutputFrame),
          quality: outputQualityFor(sequenceQuality),
          loudness: outputLoudnessFor(sequenceOutputLoudness),
          captionSidecar: captionSidecarFor(sequenceCaptionSidecar),
          keyframeSeconds: keyframeSecondsFor(sequenceKeyframe),
          maxBitrateKbps: bitrateCapFor(sequenceBitrateCap),
          intraOnly: sequenceIntraOnly,
          pixelAspect: pixelAspectFor(sequencePixelAspect),
          h264Level: h264LevelFor(sequenceH264Level),
          scaling: outputScalingFor(sequenceOutputScaling),
          audio: sequenceAudio,
          channels: audioChannelsFor(sequenceAudioChannels),
          deliveryRate: outputRateFor(sequenceDeliveryRate),
          media: outputMediaFor(sequenceOutputMedia),
          rate: authoredSequenceRate,
          range: sequenceRange,
          overlay: sequenceOverlay,
          audioTrack: { gainMilli: a1GainMilli, mute: a1Muted },
        },
      );
  };

  const handleSubmitSequence = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || sequence.length < 2 || sequenceBusy) return;
    const projectId = snapshot.projectId;
    const selection = projectSelection.current;
    setSequenceBusy(true);
    setSequenceError("");
    try {
      const resolved = await resolveSequence(client, snapshot);
      const draft = draftFromSequence(snapshot, resolved);
      const view = describeSequence(snapshot, resolved, authoredSequenceRate);
      await client.submitPlan({
        requestId: nextReqId("plan-seq"),
        runId: nextReqId("run-seq"),
        toolCallId: nextReqId("tc-seq"),
        draft,
      });
      await refreshProject(projectId);
      if (projectSelection.current === selection) {
        const seconds = secondsToCleanString(view.totalSec, 2);
        setStatus(`序列方案已提交 · ${resolved.length} 段 / ${seconds} 秒，请在审批队列确认。`);
        pushMessage(
          "assistant",
          `已提交 ${resolved.length} 段串联序列方案（总时长 ${seconds} 秒，帧栅格 ${
            view.rate ? `${view.rate.num}/${view.rate.den}` : "未知"
          } fps）至审批队列。`,
        );
      }
    } catch (err) {
      if (projectSelection.current === selection) setSequenceError(formatError(err));
    } finally {
      if (projectSelection.current === selection) setSequenceBusy(false);
    }
  };

  return {
    sequenceEdits,
    setSequenceEdits,
    sequence,
    sequenceIndexOf,
    editSequence,
    sequenceHistoryInfo,
    undoSequence,
    redoSequence,
    sequenceError,
    setSequenceError,
    sequenceLockNotice,
    setSequenceLockNotice,
    sequenceBusy,
    setSequenceBusy,
    sequenceTransition,
    setSequenceTransition,
    sequenceTransitionSeconds,
    setSequenceTransitionSeconds,
    sequenceOutputFrame,
    setSequenceOutputFrame,
    sequenceQuality,
    setSequenceQuality,
    sequenceOutputLoudness,
    setSequenceOutputLoudness,
    sequenceCaptionSidecar,
    setSequenceCaptionSidecar,
    sequenceKeyframe,
    setSequenceKeyframe,
    sequenceBitrateCap,
    setSequenceBitrateCap,
    sequenceIntraOnly,
    setSequenceIntraOnly,
    sequenceTransitionAudio,
    setSequenceTransitionAudio,
    sequencePixelAspect,
    setSequencePixelAspect,
    sequenceAudioChannels,
    setSequenceAudioChannels,
    sequenceH264Level,
    setSequenceH264Level,
    sequenceOutputScaling,
    setSequenceOutputScaling,
    sequenceAudio,
    setSequenceAudio,
    sequenceDeliveryRate,
    setSequenceDeliveryRate,
    sequenceOutputMedia,
    setSequenceOutputMedia,
    sequenceRangeStart,
    setSequenceRangeStart,
    sequenceRangeLength,
    setSequenceRangeLength,
    sequenceFrameRate,
    setSequenceFrameRate,
    sequenceOverlay,
    setSequenceOverlay,
    sequenceRangesOpen,
    setSequenceRangesOpen,
    sequenceFadesOpen,
    setSequenceFadesOpen,
    sequenceRazorSec,
    setSequenceRazorSec,
    sequenceMarkIn,
    setSequenceMarkIn,
    sequenceMarkOut,
    setSequenceMarkOut,
    sequenceCaptionsOpen,
    setSequenceCaptionsOpen,
    sequenceCaptionMode,
    setSequenceCaptionMode,
    sequenceCaptionStyle,
    setSequenceCaptionStyle,
    a1Muted,
    setA1Muted,
    a1GainMilli,
    setA1GainMilli,
    a1Solo,
    setA1Solo,
    addSequenceCaption,
    addSequenceClip,
    addSequenceOverlay,
    authoredSequenceRate,
    clearSequence,
    clearSequenceMarks,
    cycleSequenceFade,
    cycleSequenceGain,
    cycleSequenceSpeed,
    handleEstimateSequence,
    handleSubmitSequence,
    draftFromSequence,
    markSequenceIn,
    markSequenceOut,
    moveSequenceClipSlot,
    removeSequenceCaption,
    removeSequenceClip,
    removeSequenceOverlay,
    resolveSequence,
    sequenceMarkedDelivery,
    sequenceProgramSec,
    sequenceRange,
    sequenceRangeSource,
    sequenceRangeSummary,
    sequenceTypedRange,
    sequenceView,
    setSequenceCaption,
    setSequenceOverlayStart,
    setSequenceTransitionIn,
    setSequenceTransitionLength,
    splitSequenceAtTime,
    toggleSequenceHold,
    toggleSequenceMute,
    toggleSequenceReverse,
    updateSequenceRange,
    writeSequenceCaptionLines,
  };
}
