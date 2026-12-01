import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type {
  ApprovalRequest,
  AssetMetadata,
  CapabilitySet,
  EditorEvent,
  EstimateTimelineResult,
  JobSnapshot,
  ListArtifactsResult,
  ModelPolicyListResultSchema,
  ObjectEditWorkflow,
  PlanningRunStatus,
  ProjectSnapshot,
  QaSummary,
  RunQuestion,
  SceneCuts,
  WaveformSummary,
} from "@ave/contracts";
import type { z } from "zod";
import type { ChatGptBridge } from "./ChatGptPanel.js";
import {
  AgentDock,
  type AgentDockTab,
  type LocalAgentMessage,
  type QueuedFollowUp,
} from "./components/AgentDock.js";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette.js";
import { MonitorDeck, type RightMonitorTab } from "./components/MonitorDeck.js";
import { ProjectRail } from "./components/ProjectRail.js";
import { ResizeHandle } from "./components/ResizeHandle.js";
import { TimelineDeck, type TimelineMarker } from "./components/TimelineDeck.js";
import { TopBar, type WorkspaceMode } from "./components/TopBar.js";
import {
  nextShuttleSpeed,
  resolveFocusScope,
  shouldIgnoreSingleKeyShortcut,
} from "./keyboard-scope.js";
import {
  buildSequenceDraft,
  moveSequenceClip,
  describeDelivery,
  describeSequenceHistory,
  emptySequenceEditHistory,
  recordSequenceEdit,
  redoSequenceEdit,
  undoSequenceEdit,
  updateSequenceRange as changeSequenceRange,
  nextSequenceGain,
  nextSequenceSpeed,
  sequenceClipFromResolved,
  sequenceSourceRequest,
  parseTransitionSeconds,
  outputFrameFor,
  captionSidecarFor,
  keyframeSecondsFor,
  audioCurveFor,
  h264LevelFor,
  audioChannelsFor,
  pixelAspectFor,
  bitrateCapFor,
  outputLoudnessFor,
  outputQualityFor,
  outputScalingFor,
  outputRateFor,
  outputMediaFor,
  nextFadeSeconds,
  razorSequence,
  nextOverlayCorner,
  nextOverlaySize,
  nextSequenceRotation,
  buildSingleTrimDraft,
  clampTrimWindow,
  deriveRenderBarStatus,
  describeAssetMeta,
  describeSequence,
  formatError,
  sequenceRateFor,
  sequenceDeliveryRange,
  sequenceMarkedRange,
  dissolvedProgramSeconds,
  planSequenceCuts,
  transitionLengthFrames,
  isStillAsset,
  parseComposerCommand,
  rationalToSeconds,
  readTrimRange,
  secondsToCleanString,
  stillClipRange,
  DEFAULT_SEQUENCE_CAPTION_STYLE,
  MAX_SEQUENCE_CAPTION_LINES,
  type SequenceCaptionLine,
  type SequenceCaptionMode,
  type SequenceCaptionStyle,
  type SequenceTransitionKind,
  type SequenceClip,
  type SequenceEditHistory,
  type SequenceOverlay,
} from "./workbench-state.js";

type ModelPolicies = z.infer<typeof ModelPolicyListResultSchema>;

declare global {
  interface Window {
    aveDesktop?: ChatGptBridge & {
      getDaemonConfig(): Promise<{ wsUrl: string; ownerToken: string; aveHome: string }>;
      pickSourceFile(): Promise<string | null>;
    };
  }
}

/** Duration of the crossfade the workbench places at every sequence cut. */
/** The band's three-way choice: no transition, or one of the two rendered kinds. */
type SequenceTransitionChoice = SequenceTransitionKind | "none";

function nextReqId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function nowTime(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function readStoredPx(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {}
  return fallback;
}

export function App() {
  const clientRef = useRef<AveClient | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const programVideoRef = useRef<HTMLVideoElement | null>(null);

  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState("正在连接本地 AVE Daemon...");
  const [capabilities, setCapabilities] = useState<CapabilitySet | null>(null);
  const [projects, setProjects] = useState<
    Array<{ projectId: string; title: string; revision: string }>
  >([]);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [newTitle, setNewTitle] = useState("原生桌面剪辑项目");
  const [selectedAssetId, setSelectedAssetId] = useState<string>("");
  const [assetMetadataMap, setAssetMetadataMap] = useState<Record<string, AssetMetadata>>({});
  const [sceneCutsMap, setSceneCutsMap] = useState<Record<string, SceneCuts>>({});
  const [waveformMap, setWaveformMap] = useState<Record<string, WaveformSummary>>({});
  const [analyzingMedia, setAnalyzingMedia] = useState(false);

  const [trimIntent, setTrimIntent] = useState("保留前 2 秒");
  const [startSec, setStartSec] = useState("0");
  const [durSec, setDurSec] = useState("2");
  const [dirtyTrim, setDirtyTrim] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [mediaDurationSec, setMediaDurationSec] = useState(0);
  const [shuttleSpeed, setShuttleSpeed] = useState(0);
  const [sourcePlaying, setSourcePlaying] = useState(false);
  const [programPlaying, setProgramPlaying] = useState(false);
  const [sourceMediaUrl, setSourceMediaUrl] = useState("");
  const [timelineEstimate, setTimelineEstimate] = useState<EstimateTimelineResult | null>(null);

  // Timeline NLE state
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [markers, setMarkers] = useState<TimelineMarker[]>([]);
  const [v1Visible, setV1Visible] = useState(true);
  const [v1Locked, setV1Locked] = useState(false);
  // The clip list and its undo history move together: every edit is a step the
  // band can name ("移除第 2 段"), like FilmCraft's History panel.
  const [sequenceEdits, setSequenceEdits] = useState<{
    clips: SequenceClip[];
    history: SequenceEditHistory;
  }>(() => ({ clips: [], history: emptySequenceEditHistory() }));
  const sequence = sequenceEdits.clips;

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

  const [uploadProgress, setUploadProgress] = useState<string>("");
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [trimFeedback, setTrimFeedback] = useState<{ assetId: string; message: string }>({
    assetId: "",
    message: "",
  });

  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [previewLabel, setPreviewLabel] = useState<string>("");
  const [objectEdits, setObjectEdits] = useState<ObjectEditWorkflow[]>([]);
  const [qaSummary, setQaSummary] = useState<QaSummary | null>(null);
  const [artifactsResult, setArtifactsResult] = useState<ListArtifactsResult | null>(null);

  // Resizable studio layout & focus
  const [workspace, setWorkspace] = useState<WorkspaceMode>("edit");
  const [rightTab, setRightTab] = useState<RightMonitorTab>("program");
  const [agentTab, setAgentTab] = useState<AgentDockTab>("stream");
  const [showRail, setShowRail] = useState(true);
  const [showTimeline, setShowTimeline] = useState(true);
  const [showAgent, setShowAgent] = useState(true);
  const [focusedPane, setFocusedPane] = useState<
    "rail" | "source" | "program" | "timeline" | "agent"
  >("source");
  const [maximizedPane, setMaximizedPane] = useState<"none" | "source" | "program">("none");
  const [railWidth, setRailWidth] = useState(() => readStoredPx("ave.railWidth", 256, 200, 420));
  const [agentWidth, setAgentWidth] = useState(() =>
    readStoredPx("ave.agentWidth", 386, 300, 560),
  );
  const [timelineHeight, setTimelineHeight] = useState(() =>
    readStoredPx("ave.timelineHeight", 232, 170, 400),
  );
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Agent stream & planning run state
  const [messages, setMessages] = useState<LocalAgentMessage[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedFollowUp[]>([]);
  const [policies, setPolicies] = useState<ModelPolicies | null>(null);
  const [activeRunId, setActiveRunId] = useState("");
  const [activeRunState, setActiveRunState] = useState("");
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [runEvents, setRunEvents] = useState<EditorEvent[]>([]);
  const [runQuestions, setRunQuestions] = useState<RunQuestion[]>([]);

  const selectedProject = useRef("");
  const projectSelection = useRef(0);
  const refreshSequence = useRef(0);
  const playOutBoundary = useRef<number | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem("ave.railWidth", String(Math.round(railWidth)));
      localStorage.setItem("ave.agentWidth", String(Math.round(agentWidth)));
      localStorage.setItem("ave.timelineHeight", String(Math.round(timelineHeight)));
    } catch {}
  }, [railWidth, agentWidth, timelineHeight]);

  const pushMessage = useCallback((role: LocalAgentMessage["role"], text: string) => {
    setMessages((prev) => [
      ...prev.slice(-60),
      { id: nextReqId("msg"), role, text, timestamp: nowTime() },
    ]);
  }, []);

  const refreshPolicies = useCallback(async (projId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.call<ModelPolicies>("video.v1.get_model_policies", {
        projectId: projId,
        requestId: nextReqId("pol"),
      });
      if (selectedProject.current === projId) setPolicies(res);
    } catch {}
  }, []);

  const refreshProject = useCallback(async (projId: string) => {
    const client = clientRef.current;
    if (!client || selectedProject.current !== projId) return;
    const version = ++refreshSequence.current;
    const [snap, edits] = await Promise.all([
      client.getProject(projId),
      client.call<{ workflows: ObjectEditWorkflow[] }>("video.v1.list_object_edits", {
        projectId: projId,
      }),
    ]);
    if (
      version !== refreshSequence.current ||
      selectedProject.current !== projId ||
      client !== clientRef.current
    ) {
      return;
    }
    setSnapshot(snap);
    setProjects((prev) =>
      prev.map((p) =>
        p.projectId === snap.projectId ? { ...p, title: snap.title, revision: snap.revision } : p,
      ),
    );
    setObjectEdits(edits.workflows);
    setSelectedAssetId((id) =>
      snap.assets.some((a) => a.assetId === id) ? id : (snap.assets[0]?.assetId ?? ""),
    );
  }, []);

  const selectProject = useCallback(
    async (projId: string) => {
      if (selectedProject.current !== projId) {
        selectedProject.current = projId;
        projectSelection.current += 1;
        setSnapshot(null);
        setObjectEdits([]);
        setPreviewUrl("");
        setPreviewLabel("");
        setSourceMediaUrl("");
        setUploadProgress("");
        setTrimFeedback({ assetId: "", message: "" });
        setTimelineEstimate(null);
        setQaSummary(null);
        setArtifactsResult(null);
        setPlayheadSec(0);
        setMediaDurationSec(0);
        setShuttleSpeed(0);
        setMarkers([]);
        setV1Visible(true);
        setV1Locked(false);
        setSequenceEdits({ clips: [], history: emptySequenceEditHistory() });
        setSequenceError("");
        setSequenceLockNotice("");
        setSequenceBusy(false);
        setSequenceTransition("crossfade");
        setSequenceTransitionSeconds("0.4");
        setSequenceOutputFrame("source");
        setSequenceQuality("default");
        setSequenceOutputLoudness("off");
        setSequenceCaptionSidecar("none");
        setSequenceKeyframe("auto");
        setSequenceBitrateCap("auto");
        setSequenceIntraOnly(false);
        setSequenceTransitionAudio("constantGain");
        setSequencePixelAspect("auto");
        setSequenceAudioChannels("mix");
        setSequenceH264Level("auto");
        setSequenceOutputScaling("fit");
        setSequenceAudio(true);
        setSequenceDeliveryRate("grid");
        setSequenceOutputMedia("video");
        setSequenceRangeStart("");
        setSequenceRangeLength("");
        setSequenceFrameRate("source");
        setSequenceOverlay(null);
        setSequenceRangesOpen(false);
        setSequenceFadesOpen(false);
        setSequenceRazorSec("1");
        setSequenceMarkIn(null);
        setSequenceMarkOut(null);
        setSequenceCaptionsOpen(false);
        setSequenceCaptionMode("metadata");
        setSequenceCaptionStyle(DEFAULT_SEQUENCE_CAPTION_STYLE);
        setA1Muted(false);
        setA1GainMilli("0");
        setA1Solo(false);
        setDirtyTrim(false);
        setActiveRunId("");
        setActiveRunState("");
        setRunStartedAt(null);
        setRunEvents([]);
        setRunQuestions([]);
      }
      await refreshProject(projId);
      await refreshPolicies(projId);
    },
    [refreshProject, refreshPolicies],
  );

  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const cfg = window.aveDesktop
          ? await window.aveDesktop.getDaemonConfig()
          : {
              wsUrl:
                new URLSearchParams(window.location.search).get("wsUrl") ??
                "ws://127.0.0.1:4789/ws",
              ownerToken:
                new URLSearchParams(window.location.search).get("token") ?? "dev-token",
              aveHome: "browser",
            };
        if (!active) return;
        const client = new AveClient({
          url: cfg.wsUrl,
          auth: { kind: "localOwner", token: cfg.ownerToken },
        });
        clientRef.current = client;
        client.onConnectionChange((isConn) => {
          if (active) setConnected(isConn);
        });
        await client.connect();
        if (!active) return;
        const list = await client.listProjects();
        if (!active) return;
        setConnected(true);
        setProjects((prev) => (prev.length > 0 ? prev : list.projects));
        setStatus(`已连接 (${cfg.aveHome})`);
        if (list.projects[0] && !selectedProject.current) {
          await selectProject(list.projects[0].projectId);
        }
        void client
          .getCapabilities()
          .then((caps) => {
            if (active) setCapabilities(caps);
          })
          .catch(() => {});
      } catch (err) {
        if (active) setStatus(`连接失败: ${formatError(err)}`);
      }
    }
    void boot();
    return () => {
      active = false;
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [selectProject]);

  const projectId = snapshot?.projectId;
  useEffect(() => {
    if (!projectId || !clientRef.current) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const client = clientRef.current;
    void client
      .subscribe(projectId, snapshot!.latestSeq, () => {
        if (active) {
          void refreshProject(projectId).catch((e) => {
            if (active) setStatus(formatError(e));
          });
        }
      })
      .then((stop) => {
        if (active) unsubscribe = stop;
        else stop();
      })
      .catch((e) => {
        if (active) setStatus(formatError(e));
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [projectId, refreshProject]);

  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const selectedAsset = useMemo(
    () => snapshot?.assets.find((a) => a.assetId === selectedAssetId) ?? snapshot?.assets[0],
    [snapshot, selectedAssetId],
  );

  useEffect(() => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    if (assetMetadataMap[selectedAsset.assetId]) return;
    let active = true;
    void client
      .call<AssetMetadata>("video.v1.get_asset_metadata", {
        requestId: nextReqId("meta"),
        projectId: snapshot.projectId,
        assetId: selectedAsset.assetId,
      })
      .then((meta) => {
        if (active) {
          setAssetMetadataMap((prev) => ({ ...prev, [selectedAsset.assetId]: meta }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [snapshot, selectedAsset, assetMetadataMap]);

  // Poll active planning run events & HITL questions
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !projectId || !activeRunId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let afterSeq = "0";
    async function poll() {
      try {
        const [runStatus, page, qPage] = await Promise.all([
          client!.call<PlanningRunStatus>("video.v1.get_planning_run", {
            projectId,
            runId: activeRunId,
          }),
          client!.call<{ events: EditorEvent[]; latestSeq: string }>("video.v1.get_run_events", {
            requestId: nextReqId("revt"),
            projectId,
            runId: activeRunId,
            afterSeq,
          }),
          client!.call<{ questions: RunQuestion[] }>("video.v1.get_run_questions", {
            requestId: nextReqId("rq"),
            projectId,
            runId: activeRunId,
          }),
        ]);
        if (disposed) return;
        setActiveRunState(runStatus.state);
        if (page.events.length) {
          afterSeq = page.events.at(-1)!.seq;
          setRunEvents((prev) => [...prev, ...page.events].slice(-80));
        }
        setRunQuestions(qPage.questions);
        if (runStatus.state === "running" || runStatus.state === "awaiting_input") {
          timer = setTimeout(poll, 900);
        } else {
          await refreshProject(projectId!);
        }
      } catch {
        if (!disposed) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [projectId, activeRunId, refreshProject]);

  // J/K/L Dynamic Shuttle Engine (supports forward 0.25x..8x and reverse -0.25x..-8x)
  useEffect(() => {
    const v = sourceVideoRef.current;
    if (!v) return;
    if (shuttleSpeed === 0) {
      v.playbackRate = 1;
      return;
    }
    if (shuttleSpeed > 0) {
      v.muted = a1Muted || shuttleSpeed !== 1;
      v.playbackRate = Math.min(8, Math.max(0.25, shuttleSpeed));
      void v.play().catch(() => {});
      return;
    }
    // Reverse shuttle via interval stepping
    v.pause();
    const timer = setInterval(() => {
      const next = Math.max(0, v.currentTime + shuttleSpeed * 0.05);
      v.currentTime = next;
      setPlayheadSec(next);
      if (next <= 0) setShuttleSpeed(0);
    }, 50);
    return () => clearInterval(timer);
  }, [shuttleSpeed, a1Muted]);

  const handleSourceTimeUpdate = useCallback((sec: number) => {
    setPlayheadSec(sec);
    if (playOutBoundary.current !== null && sec >= playOutBoundary.current) {
      sourceVideoRef.current?.pause();
      setShuttleSpeed(0);
      playOutBoundary.current = null;
    }
  }, []);

  const handleWorkspaceChange = (mode: WorkspaceMode) => {
    setWorkspace(mode);
    setMaximizedPane("none");
    if (mode === "object") {
      setRightTab("object");
    } else if (mode === "delivery") {
      setRightTab("qa");
      setAgentTab("jobs");
    } else {
      setRightTab("program");
      setAgentTab("stream");
    }
  };

  const handleCreateProject = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const snap = await client.createProject({ requestId: nextReqId("proj"), title: newTitle });
      const list = await client.listProjects();
      setProjects(list.projects);
      await selectProject(snap.projectId);
      setStatus(`已创建项目 ${snap.title}`);
      pushMessage("system", `已创建并切换到项目「${snap.title}」。`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleUploadFile = async (file: File | undefined) => {
    const client = clientRef.current;
    if (!client || !snapshot || !file || uploading) return;
    const proj = snapshot.projectId;
    setUploading(true);
    setUploadProgress(`正在读取 ${file.name}…`);
    try {
      const importer = new SourceImport(proj, file, nextReqId("upload"));
      const asset = await importer.transfer(
        createUploadChannels(client),
        sha256HexBrowserSafe,
        (bytes) => {
          if (selectedProject.current !== proj) return;
          setUploadProgress(
            bytes === file.size
              ? `正在解析 ${file.name} 并生成预览…`
              : `正在导入 ${file.name} · ${Math.floor((bytes * 100) / file.size)}%`,
          );
        },
      );
      if (selectedProject.current !== proj) return;
      await refreshProject(proj);
      if (selectedProject.current !== proj) return;
      setSelectedAssetId(asset.assetId);
      setUploadProgress(`已导入 ${asset.displayName}`);
      pushMessage("system", `已导入不可变源素材 ${asset.displayName} (${asset.original.bytes} B)。`);
    } catch (err) {
      if (selectedProject.current === proj) setUploadProgress(`导入失败 · ${formatError(err)}`);
    } finally {
      setUploading(false);
    }
  };

  const handleEstimateTimeline = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    try {
      const range = readTrimRange(startSec, durSec);
      const draft = buildSingleTrimDraft(snapshot, selectedAsset, range, trimIntent);
      const est = await client.call<EstimateTimelineResult>("video.v1.estimate_timeline", {
        requestId: nextReqId("est"),
        draft,
      });
      setTimelineEstimate(est);
      setStatus(`预估输出时长 ${est.effectiveMainDurationSeconds} 秒`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const submitTrimWithValues = async (startStr: string, durStr: string, intentStr: string) => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || submitting) return;
    const assetId = selectedAsset.assetId;
    setSubmitting(true);
    setTrimFeedback({ assetId, message: "正在核对素材时间并提交方案…" });
    try {
      const requestedTrimRange = readTrimRange(startStr, durStr);
      const metadata = await client.call<AssetMetadata>("video.v1.get_asset_metadata", {
        requestId: nextReqId("trim-range"),
        projectId: snapshot.projectId,
        assetId,
        requestedTrimRange,
      });
      if (selectedProject.current !== snapshot.projectId) return;
      setAssetMetadataMap((prev) => ({ ...prev, [assetId]: metadata }));
      if (metadata.contentHash !== selectedAsset.original.sha256 || !metadata.resolvedTrimRange) {
        throw new Error("素材时间信息已变化，请重新选择素材。");
      }
      const range = metadata.resolvedTrimRange;
      const draft = buildSingleTrimDraft(snapshot, selectedAsset, range, intentStr);
      await client.submitPlan({
        requestId: nextReqId("plan"),
        runId: nextReqId("run"),
        toolCallId: nextReqId("tc"),
        draft,
      });
      await refreshProject(snapshot.projectId);
      setDirtyTrim(false);
      if (selectedProject.current === snapshot.projectId) {
        const seconds = Number(range.duration.num) / Number(range.duration.den);
        const msg = `裁剪方案已提交 · 实际时长 ${Number(seconds.toFixed(6))} 秒，请在审批队列确认。`;
        setTrimFeedback({ assetId, message: msg });
        pushMessage("assistant", `已提交 FFmpeg 裁剪方案「${intentStr}」至审批队列。`);
      }
    } catch (err) {
      if (selectedProject.current === snapshot.projectId) {
        setTrimFeedback({ assetId, message: `裁剪方案提交失败 · ${formatError(err)}` });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitTrimPlan = () => submitTrimWithValues(startSec, durSec, trimIntent);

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
      setAssetMetadataMap((prev) => ({ ...prev, [clip.assetId]: metadata }));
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

  const handleSubmitSequence = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || sequence.length < 2 || sequenceBusy) return;
    const projectId = snapshot.projectId;
    const selection = projectSelection.current;
    setSequenceBusy(true);
    setSequenceError("");
    try {
      const resolved = await resolveSequence(client, snapshot);
      const draft = buildSequenceDraft(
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

  const ensureAssetAnalyzed = async (projId: string, assetId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const created = await client.call<{ job: JobSnapshot; deduplicated: boolean }>(
      "video.v1.analyze_asset",
      {
        requestId: nextReqId("analyze"),
        projectId: projId,
        assetId,
      },
    );
    let current = created.job;
    const deadline = Date.now() + 25_000;
    while (
      current.state !== "completed" &&
      current.state !== "failed" &&
      current.state !== "cancelled" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 200));
      current = await client.getJob(projId, current.jobId);
    }
    if (current.state !== "completed") {
      throw new Error(current.error?.sanitizedDetail ?? `素材分析未完成 (${current.state})`);
    }
    await refreshProject(projId);
  };

  const handleAnalyzeCuts = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || analyzingMedia) return;
    setAnalyzingMedia(true);
    setStatus("正在运行素材分析与切点提取…");
    try {
      let cuts: SceneCuts;
      try {
        cuts = await client.call<SceneCuts>("video.v1.get_scene_cuts", {
          requestId: nextReqId("cuts"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      } catch {
        await ensureAssetAnalyzed(snapshot.projectId, selectedAsset.assetId);
        cuts = await client.call<SceneCuts>("video.v1.get_scene_cuts", {
          requestId: nextReqId("cuts"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      }
      setSceneCutsMap((prev) => ({ ...prev, [selectedAsset.assetId]: cuts }));
      setStatus(`场景切点分析完成：共 ${cuts.cutCount} 个切点`);
      pushMessage("assistant", `已提取 ${selectedAsset.displayName} 场景切点：${cuts.cutCount} 处。`);
    } catch (err) {
      setStatus(`场景切点分析失败: ${formatError(err)}`);
    } finally {
      setAnalyzingMedia(false);
    }
  };

  const handleAnalyzeWaveform = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || analyzingMedia) return;
    setAnalyzingMedia(true);
    setStatus("正在运行素材分析与音频波形提取…");
    try {
      let wf: WaveformSummary;
      try {
        wf = await client.call<WaveformSummary>("video.v1.get_waveform", {
          requestId: nextReqId("wave"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      } catch {
        await ensureAssetAnalyzed(snapshot.projectId, selectedAsset.assetId);
        wf = await client.call<WaveformSummary>("video.v1.get_waveform", {
          requestId: nextReqId("wave"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      }
      setWaveformMap((prev) => ({ ...prev, [selectedAsset.assetId]: wf }));
      setStatus(`音频波形提取完成：${wf.bucketCount} 采样桶`);
      pushMessage("assistant", `已提取 ${selectedAsset.displayName} 音频波形（${wf.bucketCount} 采样桶）。`);
    } catch (err) {
      setStatus(`音频波形提取失败: ${formatError(err)}`);
    } finally {
      setAnalyzingMedia(false);
    }
  };

  const handleDecideApproval = async (
    approval: ApprovalRequest,
    decision: "approve" | "reject",
  ) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      await client.decideApproval({
        requestId: nextReqId("dec"),
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision,
        ...(decision === "approve" && approval.purpose !== "input" ? { startJob: true } : {}),
      });
      await refreshProject(snapshot.projectId);
      const msg = decision === "approve" ? `已批准 ${approval.purpose} 并创建任务` : "已拒绝审批";
      setStatus(msg);
      pushMessage("system", msg);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleRevokeApproval = async (approval: ApprovalRequest) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      await client.revokeApproval({
        requestId: nextReqId("rev"),
        projectId: snapshot.projectId,
        approvalId: approval.approvalId,
      });
      await refreshProject(snapshot.projectId);
      setStatus(`已撤销审批 ${approval.approvalId.slice(0, 8)}`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleJobControl = async (job: JobSnapshot, action: "cancel" | "retry") => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      await client.controlJob({
        requestId: nextReqId("ctl"),
        projectId: snapshot.projectId,
        jobId: job.jobId,
        action,
      });
      await refreshProject(snapshot.projectId);
      setStatus(`已请求${action === "cancel" ? "取消" : "重试"}任务 ${job.jobId.slice(0, 8)}`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleLoadQa = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      const [qa, arts] = await Promise.all([
        client
          .call<QaSummary>("video.v1.get_qa_summary", {
            requestId: nextReqId("qa"),
            projectId: snapshot.projectId,
            jobId: job.jobId,
          })
          .catch(() => null),
        client
          .call<ListArtifactsResult>("video.v1.list_artifacts", {
            requestId: nextReqId("art"),
            projectId: snapshot.projectId,
            jobId: job.jobId,
          })
          .catch(() => null),
      ]);
      setQaSummary(qa);
      setArtifactsResult(arts);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleDownloadJobArtifact = async (job: JobSnapshot, save = false) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const artifact =
      job.artifacts.find((a) => a.kind === "export") ??
      job.artifacts.find((a) => a.kind === "candidate");
    if (!artifact || (save && (job.kind !== "export" || artifact.kind !== "export"))) return;
    try {
      const { bytes } = await downloadArtifactBytes(client, {
        projectId: snapshot.projectId,
        assetId: artifact.artifactId,
        revision: artifact.revision,
      });
      const blob = new Blob([bytes.slice().buffer], { type: artifact.blob.mediaType });
      const url = URL.createObjectURL(blob);
      if (save) {
        const link = document.createElement("a");
        link.href = url;
        // What the file is decides the extension a person expects: an audio-only
        // delivery is an .m4a (the same MPEG-4 with one track).
        link.download = `AVE-${job.jobId.slice(0, 8)}.${
          artifact.blob.mediaType.startsWith("audio/") ? "m4a" : "mp4"
        }`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        setStatus("已校验成片并发起保存");
        return;
      }
      setPreviewUrl(url);
      setPreviewLabel(`${artifact.artifactId} · ${bytes.byteLength} B`);
      setRightTab("program");
      setStatus(`已校验下载 ${artifact.artifactId} (${bytes.byteLength} 字节)`);
      void handleLoadQa(job);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  /**
   * Save the caption sidecar an export delivered (FilmCraft's
   * `Captions ▸ Create Sidecar File`): a second file, so it gets its own button
   * and its own extension rather than being packed into the media download.
   */
  const handleSaveCaptionSidecar = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const artifact = job.artifacts.find((entry) => entry.kind === "captions");
    if (!artifact) return;
    try {
      const { bytes } = await downloadArtifactBytes(client, {
        projectId: snapshot.projectId,
        assetId: artifact.artifactId,
        revision: artifact.revision,
      });
      const url = URL.createObjectURL(
        new Blob([bytes.slice().buffer], { type: artifact.blob.mediaType }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = `AVE-${job.jobId.slice(0, 8)}.${artifact.blob.mediaType === "text/vtt" ? "vtt" : "srt"}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setStatus(`已校验字幕文件并发起保存（${bytes.byteLength} 字节）`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleOpenObjectEdit = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    try {
      await client.call("video.v1.open_object_edit", {
        requestId: nextReqId("oe"),
        projectId: snapshot.projectId,
        assetId: selectedAsset.assetId,
        expectedRevision: snapshot.revision,
        sourceRange: readTrimRange(startSec, durSec),
      });
      await refreshProject(snapshot.projectId);
      setRightTab("object");
      setStatus("已开启对象编辑工作流");
      pushMessage("assistant", `已为 ${selectedAsset.displayName} 开启 6 态对象编辑工作流。`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const queue = useMemo(
    () =>
      (snapshot?.approvals ?? []).filter(
        (a) =>
          !objectEdits.some(
            (wf) =>
              wf.maskApprovalId &&
              (wf.maskApprovalId === a.approvalId ||
                a.requiredInputs.some(
                  (input) => input.type === "anchor_approval" && input.id === wf.maskApprovalId,
                )),
          ),
      ),
    [snapshot?.approvals, objectEdits],
  );

  const handleSendComposer = useCallback(
    async (rawText: string) => {
      const client = clientRef.current;
      if (!client || !snapshot) return;
      pushMessage("user", rawText);
      const parsed = parseComposerCommand(rawText);

      if (parsed.kind === "help") {
        pushMessage(
          "assistant",
          "可用指令：\n• /trim <起秒> <长秒> [意图] — 提交 FFmpeg 裁剪方案\n• /cuts — 分析场景切点\n• /waveform — 提取音频波形\n• /object — 开启去人/对象编辑\n• /approve — 批准首条待审方案\n• @素材名 — 在指令中引用项目素材\n或直接输入自然语言交由已配置的 Planner 模型规划。",
        );
        return;
      }
      if (parsed.kind === "trim") {
        setStartSec(parsed.start);
        setDurSec(parsed.duration);
        setTrimIntent(parsed.intent);
        await submitTrimWithValues(parsed.start, parsed.duration, parsed.intent);
        return;
      }
      if (parsed.kind === "cuts") {
        await handleAnalyzeCuts();
        return;
      }
      if (parsed.kind === "waveform") {
        await handleAnalyzeWaveform();
        return;
      }
      if (parsed.kind === "object") {
        await handleOpenObjectEdit();
        return;
      }
      if (parsed.kind === "approve") {
        const firstPending = queue.find((a) => a.status === "pending");
        if (!firstPending) {
          pushMessage("system", "当前没有待审批方案。");
        } else {
          await handleDecideApproval(firstPending, "approve");
        }
        return;
      }

      const enabledPolicy = policies?.policies.find(
        (p) =>
          p.enabled &&
          p.stages.includes("planning") &&
          (p.location === "local" || policies.allowCloudModels),
      );
      if (!enabledPolicy && !selectedAsset) {
        pushMessage(
          "system",
          "尚未配置可用的 Planning 模型策略。请切到右侧「模型」标签配置本地/云模型策略（或桌面版登录 ChatGPT 套餐），也可以直接使用 /trim、/cuts、/waveform、/object 命令操作。",
        );
        setAgentTab("models");
        return;
      }
      try {
        const runStatus = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
          requestId: nextReqId("planrun"),
          projectId: snapshot.projectId,
          ...(enabledPolicy ? { model: { provider: enabledPolicy.provider, id: enabledPolicy.modelId } } : {}),
          ...(selectedAsset ? { objectEditScope: {
            assetId: selectedAsset.assetId,
            expectedRevision: snapshot.revision,
            sourceRange: readTrimRange(startSec, durSec),
          } } : {}),
          prompt: parsed.text,
        });
        if (runStatus.objectWorkflowId) {
          await refreshProject(snapshot.projectId);
          setRightTab("object");
          pushMessage("assistant", "正在分析人物。请在对象编辑面板确认要移除和保留的人。");
          return;
        }
        if (!enabledPolicy) return;
        setActiveRunId(runStatus.runId);
        setActiveRunState(runStatus.state);
        setRunStartedAt(Date.now());
        setRunEvents([]);
        setRunQuestions([]);
        pushMessage(
          "assistant",
          `已启动规划运行 ${runStatus.runId.slice(0, 8)}（模型 ${enabledPolicy.provider}/${enabledPolicy.modelId}）。`,
        );
      } catch (err) {
        if (!enabledPolicy) setAgentTab("models");
        pushMessage("system", `规划启动失败：${formatError(err)}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, selectedAsset, startSec, durSec, policies, queue, refreshProject],
  );

  // Flush first queued follow-up automatically once active run finishes
  useEffect(() => {
    const active = activeRunState === "running" || activeRunState === "awaiting_input";
    if (!active && queuedMessages.length > 0) {
      const [next, ...rest] = queuedMessages;
      setQueuedMessages(rest);
      if (next) void handleSendComposer(next.text);
    }
  }, [activeRunState, queuedMessages, handleSendComposer]);

  const handleSteerRun = async (text: string) => {
    const client = clientRef.current;
    if (!client || !snapshot || !activeRunId) return;
    pushMessage("user", `[引导] ${text}`);
    try {
      await client.call("video.v1.steer_planning_run", {
        requestId: nextReqId("steer"),
        projectId: snapshot.projectId,
        runId: activeRunId,
        message: text,
      });
      setStatus("已发送实时引导指令");
    } catch (err) {
      pushMessage("system", `引导失败：${formatError(err)}`);
    }
  };

  // Transport, markers, audio exclusivity & FocusScope shortcuts
  const selectedMetadata = selectedAsset ? (assetMetadataMap[selectedAsset.assetId] ?? null) : null;
  const assetMetaSummary = selectedAsset
    ? describeAssetMeta(selectedAsset, selectedMetadata)
    : null;
  const currentFps = assetMetaSummary?.fps ?? 25;
  const totalMediaSec = Math.max(assetMetaSummary?.durationSec ?? 0, mediaDurationSec, 0);

  const seekSource = useCallback((sec: number) => {
    const safe = Math.max(0, sec);
    playOutBoundary.current = null;
    setShuttleSpeed(0);
    setPlayheadSec(safe);
    if (sourceVideoRef.current) {
      sourceVideoRef.current.currentTime = safe;
    }
  }, []);

  const togglePlay = useCallback(() => {
    const v = sourceVideoRef.current;
    if (!v) return;
    setShuttleSpeed(0);
    playOutBoundary.current = null;
    if (v.paused) {
      programVideoRef.current?.pause();
      v.playbackRate = 1;
      v.muted = a1Muted;
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, [a1Muted]);

  const stepFrame = useCallback(
    (delta: number) => {
      const step = 1 / currentFps;
      seekSource(playheadSec + delta * step);
    },
    [currentFps, playheadSec, seekSource],
  );

  const markIn = useCallback(() => {
    if (v1Locked) {
      setStatus("V1 已锁定：解锁后才能改入点。");
      return;
    }
    const curStart = Number.parseFloat(startSec) || 0;
    const curDur = Number.parseFloat(durSec) || 2;
    const curEnd = Math.max(playheadSec + 0.04, curStart + curDur);
    const clamped = clampTrimWindow(playheadSec, curEnd - playheadSec, totalMediaSec || curEnd);
    setStartSec(secondsToCleanString(clamped.start));
    setDurSec(secondsToCleanString(clamped.duration));
    setDirtyTrim(true);
    setStatus(`已将入点设为 ${secondsToCleanString(clamped.start)}s`);
  }, [v1Locked, playheadSec, startSec, durSec, totalMediaSec]);

  const markOut = useCallback(() => {
    if (v1Locked) {
      setStatus("V1 已锁定：解锁后才能改出点。");
      return;
    }
    const curStart = Math.min(Number.parseFloat(startSec) || 0, Math.max(0, playheadSec - 0.04));
    const nextDur = Math.max(0.04, playheadSec - curStart);
    const clamped = clampTrimWindow(curStart, nextDur, totalMediaSec || playheadSec);
    setStartSec(secondsToCleanString(clamped.start));
    setDurSec(secondsToCleanString(clamped.duration));
    setDirtyTrim(true);
    setStatus(`已将出点设为 ${secondsToCleanString(clamped.start + clamped.duration)}s`);
  }, [v1Locked, playheadSec, startSec, totalMediaSec]);

  const playInToOut = useCallback(() => {
    const v = sourceVideoRef.current;
    if (!v) return;
    const s = Math.max(0, Number.parseFloat(startSec) || 0);
    const d = Math.max(0.04, Number.parseFloat(durSec) || 2);
    programVideoRef.current?.pause();
    setShuttleSpeed(0);
    v.currentTime = s;
    setPlayheadSec(s);
    playOutBoundary.current = s + d;
    v.playbackRate = 1;
    v.muted = a1Muted;
    void v.play().catch(() => {});
  }, [startSec, durSec, a1Muted]);

  const addMarkerAtPlayhead = useCallback(() => {
    setMarkers((prev) => [
      ...prev,
      { id: nextReqId("mk"), sec: Number(playheadSec.toFixed(3)), label: `M${prev.length + 1}` },
    ]);
    setStatus(`已在 ${secondsToCleanString(playheadSec, 2)}s 添加标记`);
  }, [playheadSec]);

  const toggleMaximizePane = useCallback(() => {
    setMaximizedPane((curr) => {
      if (curr !== "none") return "none";
      return focusedPane === "program" ? "program" : "source";
    });
  }, [focusedPane]);

  // Three-layer FocusScope Keyboard Engine
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key === "Process") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      // Ctrl/Cmd+Z unwinds the band's last named edit; inside a text field the
      // browser's own text undo stays in charge, as an editor should.
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "z" &&
        !paletteOpen &&
        resolveFocusScope(e.target, paletteOpen) !== "editable"
      ) {
        e.preventDefault();
        if (e.shiftKey) redoSequence();
        else undoSequence();
        return;
      }
      if (e.altKey && e.key.toLowerCase() === "k" && selectedAsset && !paletteOpen) {
        e.preventDefault();
        playInToOut();
        return;
      }
      if (shouldIgnoreSingleKeyShortcut(e, paletteOpen)) return;

      const lower = e.key.toLowerCase();
      if (e.code === "Space" && selectedAsset) {
        e.preventDefault();
        togglePlay();
      } else if ((lower === "j" || lower === "k" || lower === "l") && selectedAsset) {
        e.preventDefault();
        if (lower === "k") {
          sourceVideoRef.current?.pause();
          setShuttleSpeed(0);
        } else {
          programVideoRef.current?.pause();
          setShuttleSpeed((curr) => nextShuttleSpeed(curr, lower, e.shiftKey));
        }
      } else if (lower === "i" && selectedAsset) {
        e.preventDefault();
        if (e.shiftKey) seekSource(Number.parseFloat(startSec) || 0);
        else markIn();
      } else if (lower === "o" && selectedAsset) {
        e.preventDefault();
        if (e.shiftKey) seekSource((Number.parseFloat(startSec) || 0) + (Number.parseFloat(durSec) || 0));
        else markOut();
      } else if (e.key === "ArrowLeft" && selectedAsset) {
        e.preventDefault();
        stepFrame(e.shiftKey ? -5 : -1);
      } else if (e.key === "ArrowRight" && selectedAsset) {
        e.preventDefault();
        stepFrame(e.shiftKey ? 5 : 1);
      } else if (lower === "m" && selectedAsset) {
        e.preventDefault();
        addMarkerAtPlayhead();
      } else if (lower === "s") {
        e.preventDefault();
        setSnapEnabled((v) => !v);
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        setTimelineZoom((z) => Math.min(6, Number((z * 1.5).toFixed(2))));
      } else if (e.key === "-") {
        e.preventDefault();
        setTimelineZoom((z) => Math.max(1, Number((z / 1.5).toFixed(2))));
      } else if (e.key === "\\") {
        e.preventDefault();
        setTimelineZoom(1);
      } else if (e.key === "`") {
        e.preventDefault();
        toggleMaximizePane();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    paletteOpen,
    selectedAsset,
    startSec,
    durSec,
    togglePlay,
    markIn,
    markOut,
    seekSource,
    stepFrame,
    playInToOut,
    addMarkerAtPlayhead,
    toggleMaximizePane,
    undoSequence,
    redoSequence,
  ]);

  const latestRenderJob = useMemo(
    () =>
      [...(snapshot?.jobs ?? [])]
        .reverse()
        .find((j) => j.kind === "export" || j.kind === "final" || j.kind === "preview"),
    [snapshot?.jobs],
  );

  const renderBarState = useMemo(
    () => deriveRenderBarStatus(snapshot, dirtyTrim),
    [snapshot, dirtyTrim],
  );

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const cmds: PaletteCommand[] = [
      { id: "new-proj", label: "新建项目", category: "actions", hint: "Project", run: () => void handleCreateProject() },
      { id: "trim", label: "提交当前裁剪方案", category: "actions", hint: "FFmpeg", run: () => void handleSubmitTrimPlan() },
      { id: "estimate", label: "预估时间线输出时长", category: "actions", hint: "Estimate", run: () => void handleEstimateTimeline() },
      { id: "cuts", label: "分析源素材场景切点", category: "actions", hint: "/cuts", run: () => void handleAnalyzeCuts() },
      { id: "wave", label: "提取源素材音频波形", category: "actions", hint: "/waveform", run: () => void handleAnalyzeWaveform() },
      { id: "obj", label: "新建去人/对象编辑工作流", category: "actions", hint: "/object", run: () => void handleOpenObjectEdit() },
      { id: "marker", label: "在当前播放头添加标记", category: "actions", hint: "M", run: addMarkerAtPlayhead },
      { id: "play-io", label: "试看入点到出点", category: "actions", hint: "Alt+K", run: playInToOut },
      { id: "ws-edit", label: "切换到剪辑工作区 (Edit)", category: "views", run: () => handleWorkspaceChange("edit") },
      { id: "ws-obj", label: "切换到对象编辑工作区 (Object)", category: "views", run: () => handleWorkspaceChange("object") },
      { id: "ws-del", label: "切换到交付审片工作区 (Delivery)", category: "views", run: () => handleWorkspaceChange("delivery") },
      { id: "max-pane", label: "最大化/还原当前监视器", category: "views", hint: "`", run: toggleMaximizePane },
      { id: "toggle-snap", label: "切换时间线磁吸开关", category: "views", hint: "S", run: () => setSnapEnabled((v) => !v) },
      { id: "toggle-rail", label: "显示/隐藏左侧项目与素材栏", category: "views", run: () => setShowRail((v) => !v) },
      { id: "toggle-tl", label: "显示/隐藏底部多轨时间线", category: "views", run: () => setShowTimeline((v) => !v) },
      { id: "toggle-agent", label: "显示/隐藏右侧 Agent 栏", category: "views", run: () => setShowAgent((v) => !v) },
    ];
    for (const asset of snapshot?.assets ?? []) {
      cmds.push({
        id: `asset-${asset.assetId}`,
        label: `切换素材：${asset.displayName}`,
        category: "assets",
        hint: `${asset.original.bytes} B`,
        run: () => setSelectedAssetId(asset.assetId),
      });
    }
    return cmds;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, selectedAsset, startSec, durSec, trimIntent, addMarkerAtPlayhead, playInToOut, toggleMaximizePane]);

  return (
    <div className="ave-studio">
      <TopBar
        workspace={workspace}
        onWorkspaceChange={handleWorkspaceChange}
        connected={connected}
        snapshot={snapshot}
        capabilities={capabilities}
        showRail={showRail}
        showTimeline={showTimeline}
        showAgent={showAgent}
        maximizedPane={maximizedPane}
        onToggleRail={() => setShowRail((v) => !v)}
        onToggleTimeline={() => setShowTimeline((v) => !v)}
        onToggleAgent={() => setShowAgent((v) => !v)}
        onToggleMaximize={toggleMaximizePane}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      <main className="ave-body">
        {showRail && (
          <>
            <ProjectRail
              width={railWidth}
              focused={focusedPane === "rail"}
              onFocus={() => setFocusedPane("rail")}
              connected={connected}
              status={status}
              projects={projects}
              snapshot={snapshot}
              newTitle={newTitle}
              onNewTitleChange={setNewTitle}
              onCreateProject={() => void handleCreateProject()}
              onSelectProject={(id) =>
                void selectProject(id).catch((e) => setStatus(formatError(e)))
              }
              selectedAssetId={selectedAsset?.assetId ?? ""}
              onSelectAsset={(id) => {
                setSelectedAssetId(id);
                setPlayheadSec(0);
                setShuttleSpeed(0);
                setTimelineEstimate(null);
              }}
              assetMetadataMap={assetMetadataMap}
              uploading={uploading}
              uploadProgress={uploadProgress}
              onUploadFile={(file) => void handleUploadFile(file)}
              onAnalyzeCuts={() => void handleAnalyzeCuts()}
              onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
              analyzingMedia={analyzingMedia}
            />
            <ResizeHandle
              axis="x"
              ariaLabel="调整左侧素材栏宽度"
              onDelta={(dx) => setRailWidth((w) => Math.max(200, Math.min(420, w + dx)))}
              onReset={() => setRailWidth(256)}
            />
          </>
        )}

        <div className="ave-center">
          <MonitorDeck
            client={clientRef.current}
            snapshot={snapshot}
            selectedAsset={selectedAsset}
            selectedMetadata={selectedMetadata}
            sourceVideoRef={sourceVideoRef}
            programVideoRef={programVideoRef}
            focusedPane={focusedPane}
            onFocusPane={(p) => setFocusedPane(p)}
            maximizedPane={maximizedPane}
            sourceMuted={a1Muted}
            sourcePlaying={sourcePlaying}
            programPlaying={programPlaying}
            onSourcePlayState={(playing) => {
              setSourcePlaying(playing);
              if (playing) programVideoRef.current?.pause();
            }}
            onProgramPlayState={(playing) => {
              setProgramPlaying(playing);
              if (playing) {
                sourceVideoRef.current?.pause();
                setShuttleSpeed(0);
              }
            }}
            sourceMediaUrl={sourceMediaUrl}
            onSourceMediaUrlChange={setSourceMediaUrl}
            shuttleSpeed={shuttleSpeed}
            playheadSec={playheadSec}
            mediaDurationSec={mediaDurationSec}
            onPlayheadChange={handleSourceTimeUpdate}
            onSeek={seekSource}
            onDurationChange={setMediaDurationSec}
            trimIntent={trimIntent}
            startSec={startSec}
            durSec={durSec}
            onTrimIntentChange={setTrimIntent}
            onStartSecChange={(val) => {
              setStartSec(val);
              setDirtyTrim(true);
            }}
            onDurSecChange={(val) => {
              setDurSec(val);
              setDirtyTrim(true);
            }}
            onMarkIn={markIn}
            onMarkOut={markOut}
            onPlayInToOut={playInToOut}
            onAddMarker={addMarkerAtPlayhead}
            onStepFrame={stepFrame}
            onTogglePlay={togglePlay}
            submittingTrim={submitting}
            trimFeedback={trimFeedback}
            timelineEstimate={timelineEstimate}
            onEstimateTimeline={() => void handleEstimateTimeline()}
            onSubmitTrimPlan={() => void handleSubmitTrimPlan()}
            sceneCuts={selectedAsset ? (sceneCutsMap[selectedAsset.assetId] ?? null) : null}
            onSelectCut={(ptsSec) => {
              seekSource(ptsSec);
              setStartSec(secondsToCleanString(ptsSec));
              setDirtyTrim(true);
            }}
            rightTab={rightTab}
            onRightTabChange={setRightTab}
            previewUrl={previewUrl}
            previewLabel={previewLabel}
            objectEdits={objectEdits}
            onOpenObjectEdit={() => void handleOpenObjectEdit()}
            onRefreshProject={refreshProject}
            onStatus={setStatus}
            latestRenderJob={latestRenderJob}
            onLoadArtifact={(job) => void handleDownloadJobArtifact(job)}
            qaSummary={qaSummary}
            artifactsResult={artifactsResult}
            onLoadQa={(job) => void handleLoadQa(job)}
            focusRight={workspace === "object"}
          />

          {showTimeline && (
            <>
              <ResizeHandle
                axis="y"
                ariaLabel="调整底部时间线高度"
                onDelta={(dy) =>
                  setTimelineHeight((h) => Math.max(170, Math.min(400, h - dy)))
                }
                onReset={() => setTimelineHeight(232)}
              />
              <TimelineDeck
                height={timelineHeight}
                focused={focusedPane === "timeline"}
                onFocus={() => setFocusedPane("timeline")}
                selectedAsset={selectedAsset}
                selectedMetadata={selectedMetadata}
                mediaDurationSec={mediaDurationSec}
                playheadSec={playheadSec}
                onSeek={seekSource}
                startSec={startSec}
                durSec={durSec}
                onTrimRangeChange={(s, d) => {
                  setStartSec(s);
                  setDurSec(d);
                  setDirtyTrim(true);
                }}
                sceneCuts={selectedAsset ? (sceneCutsMap[selectedAsset.assetId] ?? null) : null}
                waveform={selectedAsset ? (waveformMap[selectedAsset.assetId] ?? null) : null}
                objectEdits={objectEdits}
                renderBarState={renderBarState}
                zoom={timelineZoom}
                onZoomChange={setTimelineZoom}
                snapEnabled={snapEnabled}
                onToggleSnap={() => setSnapEnabled((v) => !v)}
                markers={markers}
                onAddMarker={addMarkerAtPlayhead}
                v1Visible={v1Visible}
                v1Locked={v1Locked}
                a1Muted={a1Muted}
                a1Solo={a1Solo}
                a1GainMilli={a1GainMilli}
                onToggleV1Visible={() => setV1Visible((v) => !v)}
                onToggleV1Locked={() => {
                  setV1Locked((locked) => !locked);
                  setSequenceLockNotice("");
                }}
                onToggleA1Muted={() => setA1Muted((v) => !v)}
                onToggleA1Solo={() => setA1Solo((v) => !v)}
                onCycleA1Gain={() =>
                  setA1GainMilli((current) => nextSequenceGain(current === "0" ? undefined : current))
                }
                onSelectObjectTrack={() => setRightTab("object")}
                onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
                onAnalyzeCuts={() => void handleAnalyzeCuts()}
                analyzingMedia={analyzingMedia}
                sequence={sequenceView.view.clips}
                sequenceRate={sequenceView.view.rate}
                sequenceTotalSec={sequenceView.view.totalSec}
                sequenceError={sequenceError || sequenceView.error || sequenceLockNotice}
                sequenceBusy={sequenceBusy}
                onAppendSequenceClip={addSequenceClip}
                onRemoveSequenceClip={removeSequenceClip}
                onClearSequence={clearSequence}
                onSubmitSequence={() => void handleSubmitSequence()}
                onEstimateSequence={() => void handleEstimateSequence()}
                sequenceTransition={sequenceTransition}
                sequenceTransitionSeconds={sequenceTransitionSeconds}
                onSequenceTransitionSecondsChange={setSequenceTransitionSeconds}
                sequenceTransitionAudio={sequenceTransitionAudio}
                onSequenceTransitionAudioChange={setSequenceTransitionAudio}
                sequenceOutputFrame={sequenceOutputFrame}
                onSequenceOutputFrameChange={setSequenceOutputFrame}
                sequenceQuality={sequenceQuality}
                sequenceOutputScaling={sequenceOutputScaling}
                onSequenceOutputScalingChange={setSequenceOutputScaling}
                sequenceAudio={sequenceAudio}
                onSequenceAudioChange={(on) => {
                  setSequenceAudio(on);
                  // A silent delivery has no sound to fold, so the band drops the
                  // channel choice instead of authoring one the renderer ignores.
                  if (!on) setSequenceAudioChannels("mix");
                }}
                sequenceAudioChannels={sequenceAudioChannels}
                onSequenceAudioChannelsChange={setSequenceAudioChannels}
                sequenceDeliveryRate={sequenceDeliveryRate}
                onSequenceDeliveryRateChange={setSequenceDeliveryRate}
                sequenceOutputMedia={sequenceOutputMedia}
                onSequenceOutputMediaChange={(next) => {
                  setSequenceOutputMedia(next);
                  // A sound-only file has no picture to key, so the band drops the
                  // interval instead of authoring a knob the delivery cannot honour.
                  if (next === "audio") {
                    setSequenceKeyframe("auto");
                    setSequenceBitrateCap("auto");
                    setSequenceIntraOnly(false);
                    setSequencePixelAspect("auto");
                    setSequenceH264Level("auto");
                  }
                }}
                sequenceRangeStart={sequenceRangeStart}
                sequenceRangeLength={sequenceRangeLength}
                onSequenceRangeStartChange={setSequenceRangeStart}
                onSequenceRangeLengthChange={setSequenceRangeLength}
                sequenceRangeSummary={sequenceRangeSummary}
                sequenceRangeSource={sequenceRangeSource}
                sequenceMarkIn={sequenceMarkIn}
                sequenceMarkOut={sequenceMarkOut}
                sequenceMarkError={sequenceMarkedDelivery.error}
                onMarkSequenceIn={markSequenceIn}
                onMarkSequenceOut={markSequenceOut}
                onClearSequenceMarks={clearSequenceMarks}
                sequenceFrameRate={sequenceFrameRate}
                onSequenceFrameRateChange={setSequenceFrameRate}
                onSequenceQualityChange={setSequenceQuality}
                sequenceOutputLoudness={sequenceOutputLoudness}
                onSequenceOutputLoudnessChange={setSequenceOutputLoudness}
                sequenceCaptionSidecar={sequenceCaptionSidecar}
                onSequenceCaptionSidecarChange={setSequenceCaptionSidecar}
                sequenceKeyframe={sequenceKeyframe}
                onSequenceKeyframeChange={setSequenceKeyframe}
                sequenceBitrateCap={sequenceBitrateCap}
                onSequenceBitrateCapChange={setSequenceBitrateCap}
                sequenceIntraOnly={sequenceIntraOnly}
                sequencePixelAspect={sequencePixelAspect}
                onSequencePixelAspectChange={setSequencePixelAspect}
                sequenceH264Level={sequenceH264Level}
                onSequenceH264LevelChange={setSequenceH264Level}
                onSequenceIntraOnlyChange={(on) => {
                  setSequenceIntraOnly(on);
                  // Every frame stays a keyframe, so an authored interval has
                  // nothing left to space: drop it rather than author both.
                  if (on) setSequenceKeyframe("auto");
                }}
                sequenceOverlay={sequenceOverlay}
                onAddSequenceOverlay={addSequenceOverlay}
                onRemoveSequenceOverlay={removeSequenceOverlay}
                onCycleSequenceOverlayCorner={() =>
                  setSequenceOverlay((prev) =>
                    prev ? { ...prev, corner: nextOverlayCorner(prev.corner) } : prev,
                  )
                }
                onSequenceOverlayStartChange={setSequenceOverlayStart}
                onCycleSequenceOverlaySize={() =>
                  setSequenceOverlay((prev) =>
                    prev ? { ...prev, sizePercent: nextOverlaySize(prev.sizePercent) } : prev,
                  )
                }
                // A fade on the card is an alpha ramp: 0 → 0.2 → 0.5 → 1 s, the same
                // ladder the main-track fade row uses.
                onCycleSequenceOverlayFade={(side) =>
                  setSequenceOverlay((prev) =>
                    prev
                      ? side === "in"
                        ? { ...prev, fadeIn: nextFadeSeconds(prev.fadeIn) }
                        : { ...prev, fadeOut: nextFadeSeconds(prev.fadeOut) }
                      : prev,
                  )
                }
                onSequenceTransitionChange={setSequenceTransition}
                onToggleSequenceMute={toggleSequenceMute}
                onCycleSequenceGain={cycleSequenceGain}
                onCycleSequenceSpeed={cycleSequenceSpeed}
                onToggleSequenceReverse={toggleSequenceReverse}
                onToggleSequenceHold={toggleSequenceHold}
                onMoveSequenceClip={moveSequenceClipSlot}
                sequenceRangesOpen={sequenceRangesOpen}
                onToggleSequenceRanges={() => setSequenceRangesOpen((v) => !v)}
                sequenceRazorSec={sequenceRazorSec}
                onSequenceRazorSecChange={setSequenceRazorSec}
                onSplitSequence={splitSequenceAtTime}
                sequenceFadesOpen={sequenceFadesOpen}
                onToggleSequenceFades={() => setSequenceFadesOpen((v) => !v)}
                onCycleSequenceFade={cycleSequenceFade}
                onSequenceTransitionInChange={setSequenceTransitionIn}
                onSequenceTransitionLengthChange={setSequenceTransitionLength}
                sequenceCaptionsOpen={sequenceCaptionsOpen}
                onToggleSequenceCaptions={() => setSequenceCaptionsOpen((v) => !v)}
                sequenceCaptionMode={sequenceCaptionMode}
                onSequenceCaptionModeChange={(mode) => setSequenceCaptionMode(mode)}
                sequenceCaptionStyle={sequenceCaptionStyle}
                onSequenceCaptionStyleChange={setSequenceCaptionStyle}
                onSequenceCaptionChange={setSequenceCaption}
                onAddSequenceCaption={addSequenceCaption}
                onRemoveSequenceCaption={removeSequenceCaption}
                onSequenceRangeChange={updateSequenceRange}
                onSequenceFramingChange={(id, aspect) =>
                  editSequence(
                    `改第 ${sequenceIndexOf(id)} 段画幅`,
                    (current) =>
                      current.map((clip) =>
                        clip.id === id
                          ? {
                              ...clip,
                              framing: {
                                aspect,
                                rotation: clip.framing?.rotation ?? "0",
                              },
                            }
                          : clip,
                      ),
                  )
                }
                onCycleSequenceRotation={(id) =>
                  editSequence(
                    `改第 ${sequenceIndexOf(id)} 段旋转`,
                    (current) =>
                      current.map((clip) =>
                        clip.id === id
                          ? {
                              ...clip,
                              framing: {
                                aspect: clip.framing?.aspect ?? "source",
                                rotation: nextSequenceRotation(clip.framing?.rotation),
                              },
                            }
                          : clip,
                      ),
                  )
                }
                onUndoSequence={undoSequence}
                onRedoSequence={redoSequence}
                sequenceUndoLabel={sequenceHistoryInfo.undoLabel}
                sequenceRedoLabel={sequenceHistoryInfo.redoLabel}
                burnInSubtitles={Boolean(
                  capabilities?.features.includes("burn-in-subtitles"),
                )}
              />
            </>
          )}
        </div>

        {showAgent && (
          <>
            <ResizeHandle
              axis="x"
              ariaLabel="调整右侧 Agent 栏宽度"
              onDelta={(dx) => setAgentWidth((w) => Math.max(300, Math.min(560, w - dx)))}
              onReset={() => setAgentWidth(386)}
            />
            <AgentDock
              width={agentWidth}
              focused={focusedPane === "agent"}
              onFocus={() => setFocusedPane("agent")}
              tab={agentTab}
              onTabChange={setAgentTab}
              client={clientRef.current}
              desktopBridge={window.aveDesktop}
              snapshot={snapshot}
              selectedAsset={selectedAsset}
              startSec={startSec}
              durSec={durSec}
              queue={queue}
              delivery={describeDelivery(snapshot ?? { approvals: [], jobs: [] })}
              onDecideApproval={(a, dec) => void handleDecideApproval(a, dec)}
              onRevokeApproval={(a) => void handleRevokeApproval(a)}
              onCancelJob={(j) => void handleJobControl(j, "cancel")}
              onRetryJob={(j) => void handleJobControl(j, "retry")}
              onSaveJobArtifact={(j) => void handleDownloadJobArtifact(j, true)}
              onSaveCaptionSidecar={(j) => void handleSaveCaptionSidecar(j)}
              onDownloadJobArtifact={(j) => void handleDownloadJobArtifact(j)}
              onInspectQa={(j) => {
                setRightTab("qa");
                void handleLoadQa(j);
              }}
              messages={messages}
              runId={activeRunId}
              runState={activeRunState}
              runStartedAt={runStartedAt}
              runEvents={runEvents}
              runQuestions={runQuestions}
              onAnswerQuestion={(questionId, answer) => {
                const client = clientRef.current;
                if (!client || !snapshot || !activeRunId) return;
                void client
                  .call("video.v1.answer_run_question", {
                    requestId: nextReqId("ans"),
                    projectId: snapshot.projectId,
                    runId: activeRunId,
                    questionId,
                    answer,
                  })
                  .then(() => {
                    pushMessage("user", `回答提问：${answer}`);
                  })
                  .catch((e) => setStatus(formatError(e)));
              }}
              onStopRun={() => {
                const client = clientRef.current;
                if (!client || !snapshot || !activeRunId) return;
                void client
                  .call("video.v1.stop_planning_run", {
                    projectId: snapshot.projectId,
                    runId: activeRunId,
                  })
                  .then(() => setStatus("已请求停止规划运行"))
                  .catch((e) => setStatus(formatError(e)));
              }}
              onSteerRun={(text) => void handleSteerRun(text)}
              queuedMessages={queuedMessages}
              onQueueFollowUp={(text) =>
                setQueuedMessages((prev) => [...prev, { id: nextReqId("q"), text }])
              }
              onSendQueuedNow={(id) => {
                const target = queuedMessages.find((m) => m.id === id);
                if (!target) return;
                setQueuedMessages((prev) => prev.filter((m) => m.id !== id));
                void handleSteerRun(target.text);
              }}
              onRemoveQueued={(id) =>
                setQueuedMessages((prev) => prev.filter((m) => m.id !== id))
              }
              onSendComposer={(text) => void handleSendComposer(text)}
              policies={policies}
              onSavePolicy={async (provider, modelId, location) => {
                const client = clientRef.current;
                if (!client || !snapshot) return;
                await client.call("video.v1.set_model_policy", {
                  requestId: nextReqId("mp"),
                  projectId: snapshot.projectId,
                  policy: {
                    provider,
                    modelId,
                    stages: ["planning"],
                    enabled: true,
                    location,
                  },
                });
                await refreshPolicies(snapshot.projectId);
                setStatus(`已登记模型策略 ${provider}/${modelId}`);
              }}
              onRemovePolicy={async (provider, modelId) => {
                const client = clientRef.current;
                if (!client || !snapshot) return;
                await client.call("video.v1.remove_model_policy", {
                  requestId: nextReqId("rmp"),
                  projectId: snapshot.projectId,
                  provider,
                  modelId,
                });
                await refreshPolicies(snapshot.projectId);
                setStatus(`已移除模型策略 ${provider}/${modelId}`);
              }}
              onToggleCloudModels={async (allow) => {
                const client = clientRef.current;
                if (!client || !snapshot) return;
                await client.call("video.v1.set_project_cloud_policy", {
                  requestId: nextReqId("cp"),
                  projectId: snapshot.projectId,
                  allowCloudModels: allow,
                });
                await refreshPolicies(snapshot.projectId);
                setStatus(allow ? "已允许此项目使用云模型" : "已关闭此项目云模型许可");
              }}
            />
          </>
        )}
      </main>

      <footer className="ave-statusbar">
        <span>
          Space 播停 · J/K/L 变速穿梭 · I/O 设入出点 · Alt+K 试看区间 · M 标记 · S 吸附 · ` 专注 · ⌘K 命令
        </span>
        <span>{status}</span>
      </footer>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={paletteCommands}
      />
    </div>
  );
}
