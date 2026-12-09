import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type {
  AcceptedEditPlan,
  ApprovalRequest,
  AssetMetadata,
  CapabilitySet,
  ConversationSummary,
  EditorEvent,
  EstimateTimelineResult,
  JobSnapshot,
  ListArtifactsResult,
  ModelPolicyListResultSchema,
  ObjectEditWorkflow,
  PlanningRunStatus,
  PlanningRunSummary,
  StartPlanningRunInput,
  ProjectSnapshot,
  QaSummary,
  RunQuestion,
  SceneCuts,
  WaveformSummary,
} from "@ave/contracts";
import type { z } from "zod";
import { pauseLegacyEditor } from "./legacy-editor.js";
import type { ChatGptBridge } from "./ChatGptPanel.js";
import { ACTIVE_RUN_WINDOW, appendLocalMessage, confirmedSubmission, mergeRunEvents, PlanningSubmissionError } from "./conversation-feed.js";
import { enablePlanningPolicy, selectedPlanningModel, startPlanning } from "./planning-model.js";
import { canPreviewJob } from "./review-model.js";
import {
  AgentDock,
  type AgentDockTab,
  type LocalAgentMessage,
  type QueuedFollowUp,
} from "./components/AgentDock.js";
import {
  CommandPalette,
  destinationId,
  type PaletteCommand,
} from "./components/CommandPalette.js";
import { useSequenceEditor } from "./sequence-editor-state.js";
import { nextReqId } from "./request-id.js";
import { MonitorDeck, type RightMonitorTab } from "./components/MonitorDeck.js";
import { ProjectRail } from "./components/ProjectRail.js";
import { PersonAssetDialog } from "./components/PersonAssetDialog.js";
import { personOverlayContinuation } from "./person-overlay-scope.js";
import { AppNavRail } from "./components/AppNavRail.js";
import { createRefreshQueue } from "./refresh-queue.js";
import { SourceProperties } from "./components/SourceProperties.js";
import { ResizeHandle } from "./components/ResizeHandle.js";
import {
  TimelineDeck,
  type TimelineMarker,
} from "./components/TimelineDeck.js";
import { ModeSwitch, RetainedView } from "./components/WorkspaceControls.js";
import { useEditingWorkspace } from "./use-editing-workspace.js";
import { SharedTimeline } from "./components/SharedTimeline.js";
import { EditingActions, clipDraft } from "./components/EditingActions.js";
import { TopBar } from "./components/TopBar.js";
import { RemoteDevicesDialog } from "./components/RemoteDevicesDialog.js";
import { useWorkspaceLayout } from "./use-workspace-layout.js";
import {
  protectsWorkspaceKeys,
  shouldSwitchWorkspace,
  type WorkspaceMode,
} from "./workspace-mode.js";
import {
  SettingsDialog,
  DeliveryDialog,
} from "./components/WorkbenchDialogs.js";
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
  type SequenceTransitionChoice,
} from "./workbench-state.js";

type ModelPolicies = z.infer<typeof ModelPolicyListResultSchema>;

declare global {
  interface Window {
    aveDesktop?: ChatGptBridge & {
      getDaemonConfig(): Promise<{
        wsUrl: string;
        ownerToken: string;
        aveHome: string;
        manualEditorUrl?: string;
      }>;
      pickSourceFile(): Promise<string | null>;
      createWorkspaceProject?(input: {
        requestId: string;
        title: string;
      }): Promise<ProjectSnapshot | null>;
      openWorkspace?(projectId: string): Promise<void>;
      openExternal?(url: string): Promise<void>;
    };
  }
}

function nowTime(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

export function App() {
  const rootRef = useRef<HTMLDivElement>(null);
  const gestureActive = useRef(false);
  const lastModeFocus = useRef<Partial<Record<WorkspaceMode, HTMLElement>>>({});
  const {
    mode,
    setMode,
    tabSwitch,
    setTabSwitch,
    showRail,
    setShowRail,
    showTimeline,
    setShowTimeline,
    showAgent,
    setShowAgent,
    railWidth,
    setRailWidth,
    agentWidth,
    setAgentWidth,
    timelineHeight,
    setTimelineHeight,
  } = useWorkspaceLayout();
  const [desktopEditorUrl, setDesktopEditorUrl] = useState<string>();
  const [projectEditor, setProjectEditor] = useState(true);
  const desktopEditorVisible = Boolean(desktopEditorUrl && mode === "manual" && !projectEditor);
  const [desktopEditorOpened, setDesktopEditorOpened] = useState(false);
  const desktopEditorFrame = useRef<HTMLIFrameElement>(null);
  const [editorSession] = useState(() => window.aveDesktop ? crypto.randomUUID() : "");
  useEffect(() => {
    if (desktopEditorVisible) setDesktopEditorOpened(true);
    else if (desktopEditorFrame.current?.contentWindow) {
      let active = true;
      void pauseLegacyEditor(desktopEditorFrame.current.contentWindow, editorSession).catch((error: Error) => {
        if (active) setStatus(error.message);
      });
      return () => { active = false; };
    }
  }, [desktopEditorVisible, editorSession]);
  const clientRef = useRef<AveClient | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const programVideoRef = useRef<HTMLVideoElement | null>(null);

  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState("正在连接本地 AVE Daemon...");
  const [capabilities, setCapabilities] = useState<CapabilitySet | null>(null);
  const [capabilitiesError, setCapabilitiesError] = useState("");
  const [projects, setProjects] = useState<
    Array<{ projectId: string; title: string; revision: string }>
  >([]);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [conversationId, setConversationId] = useState("legacy");
  const conversationRef = useRef({ projectId: "", id: "legacy" });
  const [creatingProject, setCreatingProject] = useState(false);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [creatingConversationProject, setCreatingConversationProject] =
    useState("");
  const [newTitle, setNewTitle] = useState("未命名项目");
  const [selectedAssetId, setSelectedAssetId] = useState<string>("");
  const [assetMetadataMap, setAssetMetadataMap] = useState<
    Record<string, AssetMetadata>
  >({});
  const [sceneCutsMap, setSceneCutsMap] = useState<Record<string, SceneCuts>>(
    {},
  );
  const [waveformMap, setWaveformMap] = useState<
    Record<string, WaveformSummary>
  >({});
  const [analyzingMedia, setAnalyzingMedia] = useState(false);

  const [trimIntent, setTrimIntent] = useState("保留选中片段");
  const [startSec, setStartSec] = useState("0");
  const [durSec, setDurSec] = useState("2");
  const [dirtyTrim, setDirtyTrim] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [mediaDurationSec, setMediaDurationSec] = useState(0);
  const [shuttleSpeed, setShuttleSpeed] = useState(0);
  const [sourcePlaying, setSourcePlaying] = useState(false);
  const [programPlaying, setProgramPlaying] = useState(false);
  const [sourceMediaUrl, setSourceMediaUrl] = useState("");
  const [timelineEstimate, setTimelineEstimate] =
    useState<EstimateTimelineResult | null>(null);

  // Timeline NLE state
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [markers, setMarkers] = useState<TimelineMarker[]>([]);
  const [v1Visible, setV1Visible] = useState(true);
  const [v1Locked, setV1Locked] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string>("");
  const [uploading, setUploading] = useState(false);
  const uploadInProgress = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [trimFeedback, setTrimFeedback] = useState<{
    assetId: string;
    message: string;
  }>({
    assetId: "",
    message: "",
  });

  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [previewLabel, setPreviewLabel] = useState<string>("");
  const [previewJob, setPreviewJob] = useState<JobSnapshot | null>(null);
  const [previewRead, setPreviewRead] = useState<{
    job: JobSnapshot;
    error?: string;
  } | null>(null);
  const previewController = useRef<AbortController | null>(null);
  const qaReadId = useRef(0);
  const cancelPreviewRead = useCallback(() => {
    previewController.current?.abort();
    previewController.current = null;
    setPreviewRead(null);
  }, []);
  const [objectEdits, setObjectEdits] = useState<ObjectEditWorkflow[]>([]);
  const [qaSummary, setQaSummary] = useState<QaSummary | null>(null);
  const [artifactsResult, setArtifactsResult] =
    useState<ListArtifactsResult | null>(null);

  // Resizable studio layout & focus
  const [compactPreview, setCompactPreview] = useState(false);
  const [workspace, setWorkspace] = useState<"edit" | "object" | "delivery">(
    "edit",
  );
  const [rightTab, setRightTab] = useState<RightMonitorTab>("program");
  const [monitorView, setMonitorView] = useState<"source" | RightMonitorTab>(
    "source",
  );
  const [agentTab, setAgentTab] = useState<AgentDockTab>("stream");
  const [focusedPane, setFocusedPane] = useState<
    "rail" | "source" | "program" | "timeline" | "agent"
  >("source");
  const [maximizedPane, setMaximizedPane] = useState<
    "none" | "source" | "program"
  >("none");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sourceRequest, setSourceRequest] = useState(0);
  const openSourcePreview = useCallback((assetId: string) => {
    setViewSource(true);
    cancelPreviewRead();
    programVideoRef.current?.pause();
    setSelectedAssetId(assetId);
    setPlayheadSec(0);
    setShuttleSpeed(0);
    setTimelineEstimate(null);
    setSourceRequest((value) => value + 1);
    if (mode === "ai") setShowAgent(true);
    setCompactPreview(true);
  }, [cancelPreviewRead, setShowAgent, mode]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [remoteDevicesOpen, setRemoteDevicesOpen] = useState(false);
  const [daemonWsUrl, setDaemonWsUrl] = useState("ws://127.0.0.1:4789/ws");
  const [reviewPlan, setReviewPlan] = useState<{
    plan: AcceptedEditPlan;
    approvalId: string;
  } | null>(null);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const captureThumbnail = useCallback(
    (assetId: string, url: string) =>
      setThumbnails((prev) =>
        prev[assetId] ? prev : { ...prev, [assetId]: url },
      ),
    [],
  );

  // Agent stream & planning run state
  const [messages, setMessages] = useState<LocalAgentMessage[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedFollowUp[]>([]);
  const [policies, setPolicies] = useState<ModelPolicies | null>(null);
  const [planningModel, setPlanningModel] = useState("");
  const [personDraft, setPersonDraft] = useState<{
    projectId: string; projectTitle: string; conversationId: string; run?: PlanningRunSummary;
  } | null>(null);
  const [showPersonDialog, setShowPersonDialog] = useState(false);
  const importingPerson = useRef(false);
  useEffect(() => { setShowPersonDialog(false); }, [snapshot?.projectId, conversationId]);
  const [activeRunId, setActiveRunId] = useState("");
  const [activeRunState, setActiveRunState] = useState("");
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [runEvents, setRunEvents] = useState<EditorEvent[]>([]);
  const activeFeed = useRef<((event: EditorEvent) => void) | null>(null);
  const [runQuestions, setRunQuestions] = useState<RunQuestion[]>([]);
  const [sourceConfirmed, setSourceConfirmed] = useState(false);
  const pendingPlanning = useRef(new Map<string, { fingerprint: string; input: StartPlanningRunInput }>());
  useEffect(() => {
    setSourceConfirmed(false);
  }, [previewJob?.jobId, selectedAssetId]);

  const [editingStamp, setEditingStamp] = useState(0);
  const editing = useEditingWorkspace(
    connected ? clientRef.current : null,
    snapshot?.projectId ?? "",
    conversationId,
    editingStamp,
  );
  const { flush: flushEditing } = editing;
  const [renderDialog, setRenderDialog] = useState(false);
  const [viewSource, setViewSource] = useState(false);
  const sharedSequenceId = editing.current?.document.sequenceId;
  useEffect(() => {
    if (sharedSequenceId) setViewSource(false);
  }, [sharedSequenceId]);
  useEffect(() => {
    if (!sharedSequenceId || mode !== "manual" || !showAgent) return;
    const compact = window.matchMedia("(max-width: 850px)");
    const pauseHiddenVideo = () => {
      if (compact.matches)
        rootRef.current
          ?.querySelectorAll("video")
          .forEach((video) => video.pause());
    };
    pauseHiddenVideo();
    compact.addEventListener("change", pauseHiddenVideo);
    return () => compact.removeEventListener("change", pauseHiddenVideo);
  }, [mode, showAgent, sharedSequenceId]);
  const selectedProject = useRef("");
  const projectSelection = useRef(0);
  const refreshSequence = useRef(0);
  const projectCache = useRef(new Map<string, ProjectSnapshot>());
  const confirmedChats = useRef(new Map<string, ConversationSummary>());
  const policyCache = useRef(new Map<string, ModelPolicies>());
  const refreshQueues = useRef(
    new Map<
      string,
      { client: AveClient; queue: ReturnType<typeof createRefreshQueue<void>> }
    >(),
  );
  const rememberProject = useCallback((value: ProjectSnapshot) => {
    const cache = projectCache.current;
    cache.delete(value.projectId);
    cache.set(value.projectId, value);
    while (cache.size > 6) {
      const oldest = cache.keys().next().value!;
      cache.delete(oldest);
      policyCache.current.delete(oldest);
      if (!refreshQueues.current.get(oldest)?.queue.busy)
        refreshQueues.current.delete(oldest);
    }
  }, []);
  const playOutBoundary = useRef<number | null>(null);

  const pushMessage = useCallback(
    (
      role: LocalAgentMessage["role"],
      text: string,
      chatId = conversationRef.current.id,
      projectId = selectedProject.current,
    ) => {
      const message: LocalAgentMessage = {
        id: nextReqId("msg"),
        role,
        text,
        timestamp: nowTime(),
        createdAt: Date.now(),
        projectId,
        conversationId: chatId,
      };
      setMessages(previous => appendLocalMessage(previous, message));
    },
    [],
  );

  const refreshPolicies = useCallback(async (projId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.call<ModelPolicies>(
        "video.v1.get_model_policies",
        {
          projectId: projId,
          requestId: nextReqId("pol"),
        },
      );
      if (client === clientRef.current) {
        policyCache.current.set(projId, res);
        if (selectedProject.current === projId) setPolicies(res);
      }
    } catch {}
  }, []);

  const refreshProject = useCallback(
    async (projId: string) => {
      const client = clientRef.current;
      if (!client || selectedProject.current !== projId) return;
      let entry = refreshQueues.current.get(projId);
      if (!entry || entry.client !== client) {
        const queue = createRefreshQueue(async () => {
          if (
            client !== clientRef.current ||
            selectedProject.current !== projId
          )
            return;
          const version = ++refreshSequence.current;
          const selection = projectSelection.current;
          let [snap, edits] = await Promise.all([
            client.getProject(projId),
            client.call<{ workflows: ObjectEditWorkflow[] }>(
              "video.v1.list_object_edits",
              {
                projectId: projId,
              },
            ),
          ]);
          if (client !== clientRef.current) return;
          const previous = projectCache.current.get(projId);
          if (previous && BigInt(snap.latestSeq) < BigInt(previous.latestSeq))
            return;
          // A read started before create_conversation may arrive after its receipt.
          // Preserve only confirmed server receipts until a snapshot includes them.
          const missingChats: ConversationSummary[] = [];
          for (const [id, chat] of confirmedChats.current) {
            if (chat.projectId !== projId) continue;
            if (snap.conversations?.some((item) => item.conversationId === id))
              confirmedChats.current.delete(id);
            else missingChats.push(chat);
          }
          if (missingChats.length)
            snap = {
              ...snap,
              conversations: [...(snap.conversations ?? []), ...missingChats],
            };
          rememberProject(snap);
          if (
            selection !== projectSelection.current ||
            version !== refreshSequence.current ||
            selectedProject.current !== projId ||
            client !== clientRef.current
          ) {
            return;
          }
          setSnapshot(snap);
          if (snap.planningRuns?.length) {
            setMessages(previous => {
              const remaining = previous.filter(message => !confirmedSubmission(message, snap.planningRuns!));
              return remaining.length === previous.length ? previous : remaining;
            });
          }
          let chatId =
            conversationRef.current.projectId === projId
              ? conversationRef.current.id
              : "";
          if (
            !chatId ||
            (chatId !== "legacy" &&
              !snap.conversations?.some(
                (chat) => chat.conversationId === chatId,
              ))
          ) {
            try {
              chatId = localStorage.getItem(`ave.conversation.${projId}`) ?? "";
            } catch {}
            if (
              !snap.conversations?.some(
                (chat) => chat.conversationId === chatId,
              ) &&
              chatId !== "legacy"
            )
              chatId = snap.conversations?.[0]?.conversationId ?? "legacy";
          }
          conversationRef.current = { projectId: projId, id: chatId };
          setConversationId(chatId);
          const latestRun = snap.planningRuns?.findLast(
            (run) =>
              run.kind !== "manual" &&
              (run.conversationId ?? "legacy") === chatId,
          );
          setActiveRunId(latestRun?.runId ?? "");
          setActiveRunState(latestRun?.state ?? "");
          setProjects((previous) => {
            const existing = previous.find(item => item.projectId === snap.projectId);
            const summary = { projectId: snap.projectId, title: snap.title, revision: snap.revision };
            if (!existing) return [...previous, summary];
            if (existing.title === snap.title && existing.revision === snap.revision) return previous;
            return previous.map(item => item.projectId === snap.projectId ? summary : item);
          });
          setObjectEdits(edits.workflows);
          setSelectedAssetId((id) =>
            snap.assets.some((a) => a.assetId === id)
              ? id
              : (snap.assets[0]?.assetId ?? ""),
          );
        });
        entry = { client, queue };
        refreshQueues.current.set(projId, entry);
      }
      await entry.queue.request();
    },
    [rememberProject],
  );

  // The band's state (clips, undo history, authoring knobs) lives in its own
  // module: one subject, one hook, instead of forty `useState`s in the page.
  const {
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
  } = useSequenceEditor({
    v1Locked,
    setStatus,
    pushMessage,
    snapshot,
    clientRef,
    assetMetadata: assetMetadataMap,
    setAssetMetadata: setAssetMetadataMap,
    setTimelineEstimate,
    selectedProject,
    projectSelection,
    refreshProject,
    selectedAssetId,
    startSec,
    durSec,
    trimIntent,
  });

  const selectProject = useCallback(
    async (projId: string, requestedChat?: string) => {
      if (selectedProject.current !== projId) {
        await flushEditing();
        setRenderDialog(false);
        setViewSource(false);
        selectedProject.current = projId;
        projectSelection.current += 1;
        const cached = projectCache.current.get(projId);
        let chat = requestedChat ?? "";
        if (!chat)
          try {
            chat = localStorage.getItem(`ave.conversation.${projId}`) ?? "";
          } catch {}
        if (
          !chat ||
          (cached &&
            chat !== "legacy" &&
            !cached.conversations?.some((item) => item.conversationId === chat))
        )
          chat =
            cached?.conversations?.[0]?.conversationId ??
            (cached ? "legacy" : "");
        conversationRef.current = { projectId: projId, id: chat };
        setConversationId(chat);
        setSnapshot(cached ?? null);
        setSelectedAssetId(cached?.assets[0]?.assetId ?? "");
        setPolicies(policyCache.current.get(projId) ?? null);
        setReviewPlan(null);
        setThumbnails({});
        setObjectEdits([]);
        cancelPreviewRead();
        qaReadId.current++;
        setSourceRequest((value) => value + 1);
        setPreviewUrl("");
        setPreviewLabel("");
        setPreviewJob(null);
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
        try {
          setPlanningModel(
            localStorage.getItem(`ave.planningModel.${projId}`) ?? "",
          );
        } catch {
          setPlanningModel("");
        }
        setQueuedMessages([]);
        setSourceConfirmed(false);
        const cachedRun = cached?.planningRuns?.findLast(
          (run) =>
            run.kind !== "manual" && (run.conversationId ?? "legacy") === chat,
        );
        setActiveRunId(cachedRun?.runId ?? "");
        setActiveRunState(cachedRun?.state ?? "");
      }
      await Promise.all([refreshProject(projId), refreshPolicies(projId)]);
    },
    [refreshProject, refreshPolicies, cancelPreviewRead, flushEditing],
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
                new URLSearchParams(window.location.search).get("token") ??
                "dev-token",
              aveHome: "browser",
              manualEditorUrl: undefined,
            };
        if (!active) return;
        setDesktopEditorUrl(cfg.manualEditorUrl);
        setDaemonWsUrl(cfg.wsUrl);
        const client = new AveClient({
          url: cfg.wsUrl,
          auth: { kind: "localOwner", token: cfg.ownerToken },
        });
        clientRef.current = client;
        projectCache.current.clear();
        confirmedChats.current.clear();
        policyCache.current.clear();
        refreshQueues.current.clear();
        client.onConnectionChange((isConn) => {
          if (active) setConnected(isConn);
        });
        await client.connect();
        if (!active) return;
        const list = await client.listProjects();
        if (!active) return;
        setConnected(true);
        setProjects((prev) => (prev.length > 0 ? prev : list.projects));
        setStatus("已连接本地项目后台");
        if (list.projects[0] && !selectedProject.current) {
          await selectProject(list.projects[0].projectId);
        }
        void client
          .getCapabilities()
          .then((caps) => {
            if (active) {
              setCapabilities(caps);
              setCapabilitiesError("");
            }
          })
          .catch((error) => {
            if (active)
              setCapabilitiesError(`读取运行条件失败：${formatError(error)}`);
          });
      } catch (err) {
        if (active) setStatus(`连接失败: ${formatError(err)}`);
      }
    }
    void boot();
    return () => {
      active = false;
      previewController.current?.abort();
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [selectProject]);

  const projectId = snapshot?.projectId;
  const recentDestinations = useRef<string[]>([]);
  useEffect(() => {
    if (!projectId || !conversationId) return;
    try {
      const saved: unknown = JSON.parse(localStorage.getItem("ave.recentNavigation") ?? "[]");
      const previous = Array.isArray(saved) ? saved.filter((value): value is string => typeof value === "string") : [];
      const ids = [destinationId(projectId, conversationId), destinationId(projectId)];
      recentDestinations.current = [...ids, ...previous.filter(id => !ids.includes(id))].slice(0, 64);
      localStorage.setItem("ave.recentNavigation", JSON.stringify(recentDestinations.current));
    } catch {}
  }, [projectId, conversationId]);
  useEffect(() => {
    if (!projectId || !clientRef.current) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const client = clientRef.current;
    void client
      .subscribe(projectId, snapshot!.latestSeq, (event) => {
        if (active) {
          activeFeed.current?.(event);
          if(event.type.startsWith("editing.")) setEditingStamp(n=>n+1);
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
    () =>
      snapshot?.assets.find((a) => a.assetId === selectedAssetId) ??
      snapshot?.assets[0],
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
          setAssetMetadataMap((prev) => ({
            ...prev,
            [selectedAsset.assetId]: meta,
          }));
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
    const knownRun = projectCache.current
      .get(projectId)
      ?.planningRuns?.find((run) => run.runId === activeRunId);
    // Completed AI conversations already have their answer in the snapshot.
    // Their tool history is fetched lazily by RunActivity when expanded.
    if (
      mode === "ai" &&
      knownRun &&
      knownRun.state !== "running" &&
      knownRun.state !== "awaiting_input"
    )
      return;
    setRunEvents([]);
    setRunQuestions([]);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let afterSeq = "0";
    activeFeed.current = event => {
      const payload = event.payload as { runId?: string } | null;
      if (event.projectId === projectId && (event.runId ?? payload?.runId) === activeRunId)
        setRunEvents(previous => mergeRunEvents(previous, [event], ACTIVE_RUN_WINDOW));
    };
    async function poll() {
      try {
        const [runStatus, page, qPage] = await Promise.all([
          client!.call<PlanningRunStatus>("video.v1.get_planning_run", {
            projectId,
            runId: activeRunId,
          }),
          client!.call<{ events: EditorEvent[]; latestSeq: string }>(
            "video.v1.get_run_events",
            {
              requestId: nextReqId("revt"),
              projectId,
              runId: activeRunId,
              afterSeq,
            },
          ),
          client!.call<{ questions: RunQuestion[] }>(
            "video.v1.get_run_questions",
            {
              requestId: nextReqId("rq"),
              projectId,
              runId: activeRunId,
            },
          ),
        ]);
        if (disposed) return;
        setActiveRunState(runStatus.state);
        if (page.events.length) {
          afterSeq = page.events.at(-1)!.seq;
          setRunEvents(previous => mergeRunEvents(previous, page.events, ACTIVE_RUN_WINDOW));
        }
        setRunQuestions(qPage.questions);
        if (
          runStatus.state === "running" ||
          runStatus.state === "awaiting_input" ||
          page.events.length === 200
        ) {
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
      activeFeed.current = null;
      disposed = true;
      clearTimeout(timer);
    };
  }, [projectId, activeRunId, refreshProject, mode]);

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

  const switchMode = useCallback(
    (next: WorkspaceMode) => {
      if (next === mode) return;
      cancelPreviewRead();
      rootRef.current?.querySelectorAll("video").forEach(v=>v.pause());
      setShuttleSpeed(0);
      setMaximizedPane("none");
      if (next === "ai") setAgentTab("stream");
      else setProjectEditor(true);
      setMode(next);
      requestAnimationFrame(() => {
        const remembered = lastModeFocus.current[next];
        if (
          remembered?.isConnected &&
          remembered.getClientRects().length &&
          !protectsWorkspaceKeys(remembered)
        )
          remembered.focus();
        else rootRef.current?.focus({ preventScroll: true });
      });
    },
    [mode, setMode, cancelPreviewRead],
  );

  useEffect(() => {
    const release = () => {
      gestureActive.current = false;
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, []);

  const handleWorkspaceChange = (mode: "edit" | "object" | "delivery") => {
    setWorkspace(mode);
    setMaximizedPane("none");
    if (mode === "object") {
      setRightTab("object");
    } else if (mode === "delivery") {
      setRightTab("qa");
      setAgentTab("stream");
    } else {
      setRightTab("program");
      setAgentTab("stream");
    }
  };

  const inspectApproval = async (approval: ApprovalRequest, adjust = false) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const project = snapshot.projectId;
    try {
      const plan =
        snapshot.plans.find(
          (p) =>
            p.planHash === approval.planHash || p.planId === approval.subjectId,
        ) ??
        (await client.call<AcceptedEditPlan>("video.v1.get_plan", {
          projectId: project,
          planId: approval.subjectId,
        }));
      if (selectedProject.current !== project) return;
      setReviewPlan({ plan, approvalId: approval.approvalId });
      const trim = plan.trimOperations[0];
      if (trim) {
        setSelectedAssetId(trim.source.assetId);
        const start =
          Number(trim.sourceRange.start.num) /
          Number(trim.sourceRange.start.den);
        seekSource(start);
        if (adjust) {
          setStartSec(secondsToCleanString(start, 6));
          setDurSec(
            secondsToCleanString(
              Number(trim.sourceRange.duration.num) /
                Number(trim.sourceRange.duration.den),
              6,
            ),
          );
          setDirtyTrim(true);
        }
      }
      setWorkspace("edit");
      switchMode("manual");
      setProjectEditor(true);
      cancelPreviewRead();
      setSourceRequest((v) => v + 1);
      setStatus(
        adjust
          ? "已载入方案范围到草稿；修改后需重新提交审批，原方案保持不变。"
          : "已定位方案素材与范围；时间线上虚线表示待确认修改。",
      );
    } catch (error) {
      setStatus(formatError(error));
    }
  };

  const handleCreateProject = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      if (creatingProject) return;
      setCreatingProject(true);
      const input = {
        requestId: nextReqId("proj"),
        title: newTitle.trim() || "未命名项目",
      };
      const snap =
        mode === "ai" && window.aveDesktop?.createWorkspaceProject
          ? await window.aveDesktop.createWorkspaceProject(input)
          : await client.createProject({
              ...input,
              ...(mode === "ai" ? { automaticExecution: true } : {}),
            });
      if (!snap) return;
      const list = await client.listProjects();
      setProjects(list.projects);
      await selectProject(snap.projectId);
      setStatus(`已创建项目 ${snap.title}`);
      pushMessage("system", `已创建并切换到项目「${snap.title}」。`);
    } catch (err) {
      setStatus(formatError(err));
    } finally {
      setCreatingProject(false);
    }
  };

  const selectConversation = async (
    id: string,
    projectId = snapshot?.projectId,
  ) => {
    if (!projectId) return;
    const changedProject = selectedProject.current !== projectId;
    if (changedProject) {
      await selectProject(projectId, id);
      if (selectedProject.current !== projectId) return;
    }
    if (!changedProject && conversationRef.current.id === id) return;
    const current =
      projectCache.current.get(projectId) ??
      (snapshot?.projectId === projectId ? snapshot : undefined);
    if (
      id !== "legacy" &&
      !current?.conversations?.some((chat) => chat.conversationId === id)
    )
      return;
    conversationRef.current = { projectId, id };
    setConversationId(id);
    try {
      localStorage.setItem(`ave.conversation.${projectId}`, id);
    } catch {}
    const run = current?.planningRuns?.findLast(
      (run) => run.kind !== "manual" && (run.conversationId ?? "legacy") === id,
    );
    setActiveRunId(run?.runId ?? "");
    setActiveRunState(run?.state ?? "");
    setRunEvents([]);
    setRunQuestions([]);
  };
  const handleCreateConversation = async (projectId = snapshot?.projectId) => {
    const client = clientRef.current;
    if (!projectId || !client || creatingConversation) return;
    const originProject = selectedProject.current;
    setCreatingConversation(true);
    setCreatingConversationProject(projectId);
    try {
      const chat = await client.call<ConversationSummary>(
        "video.v1.create_conversation",
        { requestId: nextReqId("chat"), projectId, title: "新聊天" },
      );
      if (client !== clientRef.current) return;
      confirmedChats.current.set(chat.conversationId, chat);
      while (confirmedChats.current.size > 128)
        confirmedChats.current.delete(
          confirmedChats.current.keys().next().value!,
        );
      const cached = projectCache.current.get(projectId);
      const confirmed = cached
        ? {
            ...cached,
            conversations: [
              ...(cached.conversations ?? []).filter(
                (item) => item.conversationId !== chat.conversationId,
              ),
              chat,
            ],
          }
        : undefined;
      if (confirmed) rememberProject(confirmed);
      if (
        selectedProject.current !== originProject &&
        selectedProject.current !== projectId
      )
        return;
      if (selectedProject.current !== projectId) {
        await selectProject(projectId, chat.conversationId);
      } else {
        conversationRef.current = { projectId, id: chat.conversationId };
        setConversationId(chat.conversationId);
        if (confirmed) setSnapshot(confirmed);
        setActiveRunId("");
        setActiveRunState("");
        setRunEvents([]);
        setRunQuestions([]);
        // The mutation event normally already scheduled a fresh snapshot. Avoid a second read.
        if (
          !cached?.conversations?.some(
            (item) => item.conversationId === chat.conversationId,
          ) &&
          !refreshQueues.current.get(projectId)?.queue.busy
        )
          void refreshProject(projectId).catch((error) =>
            setStatus(formatError(error)),
          );
      }
      if (selectedProject.current === projectId)
        try {
          localStorage.setItem(
            `ave.conversation.${projectId}`,
            chat.conversationId,
          );
        } catch {}
    } catch (error) {
      setStatus(formatError(error));
    } finally {
      setCreatingConversation(false);
      setCreatingConversationProject("");
    }
  };

  const importProjectFile = async (proj: string, file: File) => {
    const client = clientRef.current;
    if (!client || selectedProject.current !== proj) throw new Error("请先回到要导入的项目。");
    if (uploadInProgress.current) throw new Error("请等待当前素材导入完成。");
    uploadInProgress.current = true;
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
      if (selectedProject.current === proj) {
        setUploadProgress(`已导入 ${asset.displayName}`);
        await refreshProject(proj).catch(err => setStatus(`素材已导入，刷新失败 · ${formatError(err)}`));
      }
      return asset;
    } catch (err) {
      if (selectedProject.current === proj) setUploadProgress(`导入失败 · ${formatError(err)}`);
      throw err;
    } finally {
      uploadInProgress.current = false;
      setUploading(false);
    }
  };

  const handleUploadFile = async (file: File | undefined) => {
    if (!file || !snapshot || uploading) return;
    const proj = snapshot.projectId;
    try {
      const asset = await importProjectFile(proj, file);
      if (selectedProject.current !== proj) return;
      openSourcePreview(asset.assetId);
      pushMessage(
        "system",
        `已导入不可变源素材 ${asset.displayName} (${asset.original.bytes} B)。`,
      );
    } catch (err) {
      if (selectedProject.current === proj)
        setUploadProgress(`导入失败 · ${formatError(err)}`);
    }
  };

  const handleEstimateTimeline = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    try {
      const range = readTrimRange(startSec, durSec);
      const draft = buildSingleTrimDraft(
        snapshot,
        selectedAsset,
        range,
        trimIntent,
      );
      const est = await client.call<EstimateTimelineResult>(
        "video.v1.estimate_timeline",
        {
          requestId: nextReqId("est"),
          draft,
        },
      );
      setTimelineEstimate(est);
      setStatus(`预估输出时长 ${est.effectiveMainDurationSeconds} 秒`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const submitTrimWithValues = async (
    startStr: string,
    durStr: string,
    intentStr: string,
    fromComposer = false,
  ) => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || submitting) return false;
    const assetId = selectedAsset.assetId;
    const chatId = conversationRef.current.id;
    setSubmitting(true);
    setTrimFeedback({ assetId, message: "正在核对素材时间并提交方案…" });
    try {
      const requestedTrimRange = readTrimRange(startStr, durStr);
      const metadata = await client.call<AssetMetadata>(
        "video.v1.get_asset_metadata",
        {
          requestId: nextReqId("trim-range"),
          projectId: snapshot.projectId,
          assetId,
          requestedTrimRange,
        },
      );
      if (selectedProject.current !== snapshot.projectId) return;
      setAssetMetadataMap((prev) => ({ ...prev, [assetId]: metadata }));
      if (
        metadata.contentHash !== selectedAsset.original.sha256 ||
        !metadata.resolvedTrimRange
      ) {
        throw new Error("素材时间信息已变化，请重新选择素材。");
      }
      const range = metadata.resolvedTrimRange;
      const draft = buildSingleTrimDraft(
        snapshot,
        selectedAsset,
        range,
        intentStr,
      );
      await client.submitPlan({
        requestId: nextReqId("plan"),
        runId: nextReqId("run"),
        toolCallId: nextReqId("tc"),
        draft,
        ...(chatId !== "legacy" ? { conversationId: chatId } : {}),
      });
      await refreshProject(snapshot.projectId);
      setDirtyTrim(false);
      if (selectedProject.current === snapshot.projectId) {
        const seconds = Number(range.duration.num) / Number(range.duration.den);
        const msg = snapshot.workspace?.automaticExecution
          ? `编辑已提交 · 实际时长 ${Number(seconds.toFixed(6))} 秒，正在自动执行。`
          : `裁剪方案已提交 · 实际时长 ${Number(seconds.toFixed(6))} 秒，请在审批队列确认。`;
        setTrimFeedback({ assetId, message: msg });
        if (!fromComposer) pushMessage(
          "assistant",
          snapshot.workspace?.automaticExecution
            ? `正在剪辑：${intentStr}。完成后会保存到工作文件夹。`
            : `已提交 FFmpeg 裁剪方案「${intentStr}」至审批队列。`,
          chatId,
        );
      }
      return true;
    } catch (err) {
      if (selectedProject.current === snapshot.projectId) {
        setTrimFeedback({
          assetId,
          message: `裁剪方案提交失败 · ${formatError(err)}`,
        });
      }
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitTrimPlan = () =>
    submitTrimWithValues(startSec, durSec, trimIntent);

  const ensureAssetAnalyzed = async (projId: string, assetId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const created = await client.call<{
      job: JobSnapshot;
      deduplicated: boolean;
    }>("video.v1.analyze_asset", {
      requestId: nextReqId("analyze"),
      projectId: projId,
      assetId,
    });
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
      throw new Error(
        current.error?.sanitizedDetail ?? `素材分析未完成 (${current.state})`,
      );
    }
    await refreshProject(projId);
  };

  const handleAnalyzeCuts = async () => {
    const client = clientRef.current;
    const chatId = conversationRef.current.id;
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
      pushMessage(
        "assistant",
        `已提取 ${selectedAsset.displayName} 场景切点：${cuts.cutCount} 处。`,
        chatId, snapshot.projectId,
      );
    } catch (err) {
      setStatus(`场景切点分析失败: ${formatError(err)}`);
    } finally {
      setAnalyzingMedia(false);
    }
  };

  const handleAnalyzeWaveform = async () => {
    const client = clientRef.current;
    const chatId = conversationRef.current.id;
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
      pushMessage(
        "assistant",
        `已提取 ${selectedAsset.displayName} 音频波形（${wf.bucketCount} 采样桶）。`,
        chatId, snapshot.projectId,
      );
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
        ...(decision === "approve" && approval.purpose !== "input"
          ? { startJob: true }
          : {}),
      });
      await refreshProject(snapshot.projectId);
      const msg =
        decision === "approve"
          ? `已批准 ${approval.purpose} 并创建任务`
          : "已拒绝审批";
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

  const handleJobControl = async (
    job: JobSnapshot,
    action: "cancel" | "retry",
  ) => {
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
      setStatus(
        `已请求${action === "cancel" ? "取消" : "重试"}任务 ${job.jobId.slice(0, 8)}`,
      );
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleLoadQa = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const readId = ++qaReadId.current;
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
      if (readId !== qaReadId.current || client !== clientRef.current) return;
      setQaSummary(qa);
      setArtifactsResult(arts);
    } catch (err) {
      if (readId === qaReadId.current && client === clientRef.current)
        setStatus(formatError(err));
    }
  };

  const handleDownloadJobArtifact = async (job: JobSnapshot, save = false) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    if (!canPreviewJob(job)) {
      setStatus(
        "此产物尚不可读取；请查看已生成的预览，或批准交付后再下载成片。",
      );
      return;
    }
    const artifact =
      job.artifacts.find((a) => a.kind === "export") ??
      job.artifacts.find((a) => a.kind === "candidate");
    if (
      !artifact ||
      (save && (job.kind !== "export" || artifact.kind !== "export"))
    )
      return;
    const controller = save ? null : new AbortController();
    const label = job.savedFile?.name ?? (job.kind === "export" ? "导出成片" : "预览视频");
    if (controller) {
      previewController.current?.abort();
      previewController.current = controller;
      qaReadId.current++;
      sourceVideoRef.current?.pause();
      programVideoRef.current?.pause();
      setProgramPlaying(false);
      setPreviewUrl("");
      setPreviewJob(job);
      setPreviewLabel(label);
      setPreviewRead({ job });
      setQaSummary(null);
      setArtifactsResult(null);
      setMaximizedPane("none");
      setRightTab("program");
    }
    try {
      const { bytes } = await downloadArtifactBytes(client, {
        projectId: snapshot.projectId,
        assetId: artifact.artifactId,
        revision: artifact.revision,
        signal: controller?.signal,
      });
      if (controller?.signal.aborted || client !== clientRef.current ||
          selectedProject.current !== snapshot.projectId) return;
      const blob = new Blob([bytes.slice().buffer], {
        type: artifact.blob.mediaType,
      });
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
      setPreviewRead(null);
      setStatus(`已打开并校验文件「${label}」`);
      void handleLoadQa(job);
    } catch (err) {
      if (controller?.signal.aborted || client !== clientRef.current ||
          selectedProject.current !== snapshot.projectId) return;
      const error = formatError(err);
      if (controller) setPreviewRead({ job, error });
      setStatus(error);
    } finally {
      if (controller && previewController.current === controller)
        previewController.current = null;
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
    const chatId = conversationRef.current.id;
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
      pushMessage(
        "assistant",
        `已为 ${selectedAsset.displayName} 开启 6 态对象编辑工作流。`,
        chatId, snapshot.projectId,
      );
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
                  (input) =>
                    input.type === "anchor_approval" &&
                    input.id === wf.maskApprovalId,
                )),
          ),
      ),
    [snapshot?.approvals, objectEdits],
  );

  const handleSendComposer = useCallback(
    async (rawText: string, preparedInput?: StartPlanningRunInput, scopeOverride?: typeof editing.scope,
      resume?: PlanningRunSummary) => {
      const client = clientRef.current;
      if (!client || !snapshot) throw new Error("后台尚未连接，请连接后重试。");
      const parsed = parseComposerCommand(rawText);
      if (preparedInput && preparedInput.projectId !== snapshot.projectId)
        throw new Error("排队请求属于其他项目，请重新选择。");
      if (parsed.kind !== "prompt" && parsed.kind !== "trim") pushMessage("user", rawText);

      if (parsed.kind === "help") {
        pushMessage(
          "assistant",
          "可用指令：\n• /看画面 当前选区发生了什么？ — 抽取预览帧，请模型根据画面回答\n• /trim <起秒> <长秒> [意图] — 提交 FFmpeg 裁剪方案\n• /cuts — 分析场景切点\n• /waveform — 提取音频波形\n• /object — 开启去人/对象编辑\n• /approve — 批准首条待审方案\n• @素材名 — 在指令中引用项目素材\n或直接输入自然语言交由已配置的 Planner 模型规划。",
        );
        return;
      }
      if (parsed.kind === "trim") {
        setStartSec(parsed.start);
        setDurSec(parsed.duration);
        setTrimIntent(parsed.intent);
        const submitted = await submitTrimWithValues(
          parsed.start,
          parsed.duration,
          parsed.intent,
          true,
        );
        if (submitted === false)
          throw new Error("裁剪方案提交失败，请检查选区和后台提示后重试。");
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

      const requestedModel = preparedInput?.model ?? resume?.model;
      const enabledPolicy = selectedPlanningModel(policies, requestedModel
        ? JSON.stringify([requestedModel.provider, requestedModel.id]) : planningModel);
      if (!enabledPolicy) {
        setAgentTab("models");
        if (resume?.model) throw new Error("原请求的规划模型未启用。请在「模型与授权」中重新启用后继续。");
        throw new Error(
          "尚未配置可用的规划模型。请在模型页登录或配置，并明确允许此项目使用所选模型。",
        );
      }
      if (
        !preparedInput &&
        !editing.current &&
        previewJob &&
        monitorView === "program" &&
        !sourceConfirmed
      ) {
        throw new Error(
          "正在观看成片，请先确认修改原素材选区；若要修改该成片，请先保存并重新导入。",
        );
      }
      await flushEditing();
      const scopeAtSend = scopeOverride ?? editing.scope;
      let chatAtSend = conversationRef.current.id;
      if (!preparedInput && chatAtSend === "legacy" && editing.current) {
        const conversation = await client.call<ConversationSummary>(
          "video.v1.create_conversation",
          {
            projectId: snapshot.projectId,
            requestId: nextReqId("editing-chat"),
          },
        );
        if (
          selectedProject.current !== snapshot.projectId ||
          conversationRef.current.id !== "legacy"
        )
          throw new Error("项目或聊天已切换，请在目标聊天发送。");
        chatAtSend = conversation.conversationId;
        confirmedChats.current.set(chatAtSend, conversation);
        conversationRef.current = { projectId: snapshot.projectId, id: chatAtSend };
        setConversationId(chatAtSend);
        try {
          localStorage.setItem(
            "ave.conversation." + snapshot.projectId,
            chatAtSend,
          );
        } catch {}
      }
      const editingAtSend =
        chatAtSend !== "legacy" ? await editing.reload() : undefined;
      if (resume && (resume.editing?.baseVersion ?? 0) !== (editingAtSend?.current?.version ?? 0))
        throw new Error("时间线版本已变化。请在当前时间线上重新选择叠加时段并发起编辑。");
      if (
        selectedProject.current !== snapshot.projectId ||
        chatAtSend !== conversationRef.current.id
      )
        throw new Error("项目或聊天已切换，请在目标聊天发送。");
      const editBinding = editingAtSend
        ? {
            editing: {
              baseVersion: editingAtSend.current?.version ?? 0,
              scope: scopeAtSend,
            },
          }
        : {};
      // Importing the foreground advances the project revision. Bind the original video
      // selection again to the latest project, independently of the currently highlighted bin item.
      const sourceScope = resume?.scope ? {
        ...resume.scope, expectedRevision: (await client.getProject(snapshot.projectId)).revision,
      } : !resume && selectedAsset ? {
        assetId: selectedAsset.assetId, expectedRevision: snapshot.revision, sourceRange: readTrimRange(startSec, durSec),
      } : undefined;
      if (selectedProject.current !== snapshot.projectId || conversationRef.current.id !== chatAtSend)
        throw new Error("项目或聊天已切换，请在目标聊天发送。");
      const currentInput = {
        ...editBinding,
        projectId: snapshot.projectId,
        ...(conversationRef.current.id !== "legacy"
          ? { conversationId: conversationRef.current.id }
          : {}),
        model: { provider: enabledPolicy.provider, id: enabledPolicy.modelId },
        ...(sourceScope ? { objectEditScope: sourceScope } : {}),
        prompt: parsed.text,
      };
      const { requestId: _queuedId, ...queuedContext } = preparedInput ?? {
        requestId: "",
      };
      const draftInput = preparedInput
        ? ({ ...queuedContext, prompt: parsed.text } as Omit<
            StartPlanningRunInput,
            "requestId"
          >)
        : currentInput;
      const fingerprint = JSON.stringify(draftInput);
      const chatId = draftInput.conversationId ?? "legacy";
      const key = JSON.stringify([draftInput.projectId, chatId]);
      let pending = pendingPlanning.current.get(key);
      if (pending?.fingerprint !== fingerprint) {
        pending = {
          fingerprint,
          input: { ...draftInput, requestId: preparedInput?.requestId ?? nextReqId("planrun") },
        };
        pendingPlanning.current.set(key, pending);
      }
      const input = pending.input;
      const sending: LocalAgentMessage = {
        id: input.requestId,
        projectId: input.projectId,
        conversationId: chatId,
        role: "user",
        text: parsed.text,
        createdAt: Date.now(),
        timestamp: nowTime(),
        submission: { state: "sending" },
      };
      setMessages(previous => appendLocalMessage(previous, sending));
      try {
        const runStatus = await startPlanning(
          input,
          (request) =>
            client.call<PlanningRunStatus>(
              "video.v1.start_planning_run",
              request,
            ),
          window.aveDesktop?.accountPlan,
        );
        if (pendingPlanning.current.get(key)?.input.requestId === input.requestId) pendingPlanning.current.delete(key);
        setMessages(previous => previous.map(message => message.id === input.requestId
          ? { ...message, submission: { state: "accepted", runId: runStatus.runId } } : message));
        if (selectedProject.current !== input.projectId) return;
        if (chatId === conversationRef.current.id) {
          setActiveRunId(runStatus.runId);
          setActiveRunState(runStatus.state);
          setRunStartedAt(Date.now());
          setRunEvents([]);
          setRunQuestions([]);
          if (runStatus.objectWorkflowId) setRightTab("object");
        }
        // A failed refresh cannot turn a confirmed daemon submission into a failed send.
        void refreshProject(input.projectId).catch(error => {
          if (selectedProject.current === input.projectId) setStatus(formatError(error));
        });
      } catch (error) {
        if (confirmedSubmission(sending, projectCache.current.get(input.projectId)?.planningRuns ?? [])) {
          pendingPlanning.current.delete(key);
          return;
        }
        const detail = formatError(error);
        setMessages(previous => previous.map(message => message.id === input.requestId
          ? { ...message, submission: { state: "failed", error: detail } } : message));
        if (selectedProject.current === input.projectId) setStatus(`规划提交失败：${detail}`);
        throw new PlanningSubmissionError(detail);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      snapshot,
      editing,
      selectedAsset,
      startSec,
      durSec,
      policies,
      planningModel,
      previewJob,
      monitorView,
      sourceConfirmed,
      queue,
      refreshProject,
    ],
  );

  // Flush first queued follow-up automatically once active run finishes
  useEffect(() => {
    const waiting = queuedMessages[0]?.afterRunId;
    const waitingState = waiting
      ? snapshot?.planningRuns?.find((run) => run.runId === waiting)?.state
      : activeRunState;
    const active =
      waitingState === "running" || waitingState === "awaiting_input";
    if (!active && queuedMessages.length > 0) {
      const [next, ...rest] = queuedMessages;
      setQueuedMessages(rest);
      if (next)
        void handleSendComposer(next.text, next.input).catch((error) => {
          pushMessage(
            "system",
            `追问未提交：${formatError(error)}。指令：${next.text}`,
          );
        });
    }
  }, [
    activeRunState,
    snapshot?.planningRuns,
    queuedMessages,
    handleSendComposer,
  ]);

  const handleSteerRun = async (text: string) => {
    const client = clientRef.current;
    if (!client || !snapshot || !activeRunId) return;
    try {
      await client.call("video.v1.steer_planning_run", {
        requestId: nextReqId("steer"),
        projectId: snapshot.projectId,
        runId: activeRunId,
        text,
      });
      setStatus("已发送实时引导指令");
    } catch (err) {
      pushMessage("system", `引导失败：${formatError(err)}`);
      throw err;
    }
  };

  // Transport, markers, audio exclusivity & FocusScope shortcuts
  const selectedMetadata = selectedAsset
    ? (assetMetadataMap[selectedAsset.assetId] ?? null)
    : null;
  const assetMetaSummary = selectedAsset
    ? describeAssetMeta(selectedAsset, selectedMetadata)
    : null;
  const currentFps = assetMetaSummary?.fps ?? 25;
  const totalMediaSec = Math.max(
    assetMetaSummary?.durationSec ?? 0,
    mediaDurationSec,
    0,
  );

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
    const clamped = clampTrimWindow(
      playheadSec,
      curEnd - playheadSec,
      totalMediaSec || curEnd,
    );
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
    const curStart = Math.min(
      Number.parseFloat(startSec) || 0,
      Math.max(0, playheadSec - 0.04),
    );
    const nextDur = Math.max(0.04, playheadSec - curStart);
    const clamped = clampTrimWindow(
      curStart,
      nextDur,
      totalMediaSec || playheadSec,
    );
    setStartSec(secondsToCleanString(clamped.start));
    setDurSec(secondsToCleanString(clamped.duration));
    setDirtyTrim(true);
    setStatus(
      `已将出点设为 ${secondsToCleanString(clamped.start + clamped.duration)}s`,
    );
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
      {
        id: nextReqId("mk"),
        sec: Number(playheadSec.toFixed(3)),
        label: `M${prev.length + 1}`,
      },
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
      const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
      const protectedFocus =
        paletteOpen ||
        settingsOpen ||
        deliveryOpen ||
        remoteDevicesOpen ||
        hasOpenDialog ||
        protectsWorkspaceKeys(e.target) ||
        protectsWorkspaceKeys(document.activeElement);
      if (
        tabSwitch &&
        shouldSwitchWorkspace(e, protectedFocus, gestureActive.current)
      ) {
        e.preventDefault();
        void flushEditing().then(()=>switchMode(mode === "ai" ? "manual" : "ai")).catch(e=>setStatus(formatError(e)));
        return;
      }
      if (e.defaultPrevented || desktopEditorVisible) return;
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === "k" &&
        !settingsOpen &&
        !deliveryOpen &&
        !remoteDevicesOpen &&
        (!hasOpenDialog || paletteOpen)
      ) {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (protectedFocus) return;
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
        if (editing.current) {
          if (!editing.busy && !editing.pending && (e.shiftKey ? editing.value?.canRedo : editing.value?.canUndo))
            void editing.change({action:e.shiftKey ? "redo" : "undo"}).catch(err=>setStatus(formatError(err)));
        } else if (e.shiftKey) redoSequence();
        else undoSequence();
        return;
      }
      if (
        e.altKey &&
        e.key.toLowerCase() === "k" &&
        selectedAsset &&
        !paletteOpen
      ) {
        e.preventDefault();
        playInToOut();
        return;
      }
      if (shouldIgnoreSingleKeyShortcut(e, paletteOpen)) return;

      if (editing.current && !viewSource) {
        if (
          e.code === "Space" &&
          !(e.target instanceof Element && e.target.closest("button,a,summary"))
        ) {
          const active = rootRef.current?.querySelector<HTMLVideoElement>(
            ".ave-shared-workspace:not([hidden]) video",
          );
          if (active) {
            e.preventDefault();
            if (active.paused)
              void active.play().catch((err) => setStatus(formatError(err)));
            else active.pause();
          }
        }
        return;
      }
      const sourcePreviewHidden = mode === "ai" && !showAgent;
      if (sourcePreviewHidden) return;
      const lower = e.key.toLowerCase();
      if (
        e.code === "Space" &&
        selectedAsset &&
        !(e.target instanceof Element && e.target.closest('button,a,summary,[role="button"],[role="tab"]'))
      ) {
        e.preventDefault();
        togglePlay();
      } else if (
        (lower === "j" || lower === "k" || lower === "l") &&
        selectedAsset
      ) {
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
        if (e.shiftKey)
          seekSource(
            (Number.parseFloat(startSec) || 0) +
              (Number.parseFloat(durSec) || 0),
          );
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
    desktopEditorVisible,
    editing, viewSource,
    mode,
    tabSwitch,
    switchMode,
    settingsOpen,
    deliveryOpen,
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
        .find(
          (j) =>
            j.kind === "export" || j.kind === "final" || j.kind === "preview",
        ),
    [snapshot?.jobs],
  );

  const renderBarState = useMemo(
    () => deriveRenderBarStatus(snapshot, dirtyTrim),
    [snapshot, dirtyTrim],
  );

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const cmds: PaletteCommand[] = [
      {
        id: "mode-ai",
        label: "切换到 AI 工作台",
        category: "views",
        hint: "Tab",
        run: () => switchMode("ai"),
      },
      {
        id: "mode-manual",
        label: "切换到手动剪辑",
        category: "views",
        hint: "Tab",
        run: () => switchMode("manual"),
      },
      {
        id: "new-proj",
        label: "新建项目",
        category: "actions",
        hint: "Project",
        run: () => void handleCreateProject(),
      },
      {
        id: "trim",
        label: "提交当前裁剪方案",
        category: "actions",
        hint: "FFmpeg",
        run: () => void handleSubmitTrimPlan(),
      },
      {
        id: "estimate",
        label: "预估时间线输出时长",
        category: "actions",
        hint: "Estimate",
        run: () => void handleEstimateTimeline(),
      },
      {
        id: "cuts",
        label: "分析源素材场景切点",
        category: "actions",
        hint: "/cuts",
        run: () => void handleAnalyzeCuts(),
      },
      {
        id: "wave",
        label: "提取源素材音频波形",
        category: "actions",
        hint: "/waveform",
        run: () => void handleAnalyzeWaveform(),
      },
      {
        id: "obj",
        label: "新建去人/对象编辑工作流",
        category: "actions",
        hint: "/object",
        run: () => void handleOpenObjectEdit(),
      },
      {
        id: "marker",
        label: "在当前播放头添加标记",
        category: "actions",
        hint: "M",
        run: addMarkerAtPlayhead,
      },
      {
        id: "play-io",
        label: "试看入点到出点",
        category: "actions",
        hint: "Alt+K",
        run: playInToOut,
      },
      {
        id: "ws-edit",
        label: "切换到剪辑工作区 (Edit)",
        category: "views",
        run: () => switchMode("manual"),
      },
      {
        id: "ws-obj",
        label: "切换到对象编辑工作区 (Object)",
        category: "views",
        run: () => handleWorkspaceChange("object"),
      },
      {
        id: "ws-del",
        label: "切换到交付审片工作区 (Delivery)",
        category: "views",
        run: () => handleWorkspaceChange("delivery"),
      },
      {
        id: "max-pane",
        label: "最大化/还原当前监视器",
        category: "views",
        hint: "`",
        run: toggleMaximizePane,
      },
      {
        id: "toggle-snap",
        label: "切换时间线磁吸开关",
        category: "views",
        hint: "S",
        run: () => setSnapEnabled((v) => !v),
      },
      {
        id: "toggle-rail",
        label: "显示/隐藏左侧项目与素材栏",
        category: "views",
        run: () => setShowRail((v) => !v),
      },
      {
        id: "toggle-tl",
        label: "显示/隐藏底部多轨时间线",
        category: "views",
        run: () => setShowTimeline((v) => !v),
      },
      {
        id: "toggle-agent",
        label: "显示/隐藏右侧 Agent 栏",
        category: "views",
        run: () => setShowAgent((v) => !v),
      },
    ];
    for (const asset of snapshot?.assets ?? []) {
      cmds.push({
        id: `asset-${asset.assetId}`,
        label: `切换素材：${asset.displayName}`,
        category: "assets",
        hint: `${asset.original.bytes} B`,
        run: () => openSourcePreview(asset.assetId),
      });
    }
    return cmds;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    switchMode,
    openSourcePreview,
    snapshot,
    selectedAsset,
    startSec,
    durSec,
    trimIntent,
    addMarkerAtPlayhead,
    playInToOut,
    toggleMaximizePane,
  ]);

  const personContinuation = personOverlayContinuation(personDraft?.run, editing.current ?? null);
  const openPersonDialog = snapshot ? (run?: PlanningRunSummary) => {
    if (importingPerson.current &&
        (personDraft?.projectId !== snapshot.projectId || personDraft.conversationId !== conversationId ||
          personDraft.run?.runId !== run?.runId)) {
      setStatus("请等待当前人物素材导入完成。"); return;
    }
    if (!importingPerson.current)
      setPersonDraft({ projectId: snapshot.projectId, projectTitle: snapshot.title, conversationId, run });
    setShowPersonDialog(true);
  } : undefined;

  return (
    <div
      ref={rootRef}
      className="ave-studio"
      data-workspace={mode}
      data-shared={!!editing.current}
      data-source-view={viewSource}
      onPlayCapture={e=>{rootRef.current?.querySelectorAll("video").forEach(v=>{if(v!==e.target && !v.paused)v.pause();});}}
      data-focus-preview={maximizedPane !== "none"}
      data-show-rail={showRail}
      data-show-agent={showAgent}
      data-show-timeline={showTimeline}
      data-compact-preview={compactPreview}
      tabIndex={-1}
      onPointerDownCapture={() => {
        gestureActive.current = true;
      }}
      onKeyDownCapture={(event) => {
        const target = event.target;
        if (
          !(target instanceof HTMLElement) ||
          target.getAttribute("role") !== "tab"
        )
          return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
          return;
        const tabs = Array.from(
          target
            .closest('[role="tablist"]')
            ?.querySelectorAll<HTMLButtonElement>(
              '[role="tab"]:not(:disabled)',
            ) ?? [],
        );
        const index = tabs.indexOf(target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        event.stopPropagation();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
                tabs.length;
        tabs[next]?.click();
        tabs[next]?.focus();
      }}
      onFocusCapture={(event) => {
        if (
          event.target instanceof HTMLElement &&
          !protectsWorkspaceKeys(event.target)
        )
          lastModeFocus.current[mode] = event.target;
      }}
      style={
        {
          "--rail-width": `${railWidth}px`,
          "--preview-width": `${agentWidth}px`,
        } as React.CSSProperties
      }
    >
      {desktopEditorVisible ? (
        <header className="ave-topbar" aria-label="AVE Studio 顶栏">
          <span className="ave-brand">AVE</span>
          <ModeSwitch mode={mode} onChange={switchMode} tabSwitch={false} />
          <div className="ave-topbar-right">
            <button type="button" className="ghost" onClick={() => setProjectEditor(true)}>
              返回共享工程
            </button>
          </div>
        </header>
      ) : (
        <TopBar
          onAssistant={() => {setAgentTab("stream");setShowAgent(v => agentTab==="stream" ? !v:true);}}
          editorActions={snapshot && clientRef.current && <EditingActions key={snapshot.projectId}
            client={clientRef.current} project={snapshot} editing={editing} asset={selectedAsset}
            fromAsset={() => clipDraft(clientRef.current!, snapshot, selectedAsset!, readTrimRange(startSec,durSec))}
            fromSequence={sequence.length ? async()=>draftFromSequence(snapshot,await resolveSequence(clientRef.current!,snapshot)):undefined}
            exportOpen={renderDialog} setExportOpen={setRenderDialog} onSave={j=>void handleDownloadJobArtifact(j,true)} />}
          onExport={() => editing.current ? setRenderDialog(true) : setDeliveryOpen(true)}
          mode={mode}
          tabSwitch={tabSwitch}
          onModeChange={next => {void flushEditing().then(()=>switchMode(next)).catch(err=>setStatus(formatError(err)));}}
          connected={connected}
          snapshot={snapshot}
          chatTitle={snapshot?.conversations?.find(chat => chat.conversationId === conversationId)?.title ??
            (conversationId === "legacy" && snapshot?.planningRuns?.some(run => !run.conversationId) ? "以前的对话" : undefined)}
          showRail={showRail}
          showTimeline={showTimeline}
          showPreview={showAgent}
          compactPreview={compactPreview}
          onCompactPreview={() => {
            setShowAgent(true);
            setCompactPreview((value) => !value);
          }}
          maximizedPane={maximizedPane}
          onToggleRail={() => setShowRail((v) => !v)}
          onToggleTimeline={() => setShowTimeline((v) => !v)}
          onTogglePreview={() => {
            setShowAgent((v) => !v);
            setCompactPreview(false);
          }}
          onToggleMaximize={toggleMaximizePane}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenRemoteDevices={() => setRemoteDevicesOpen(true)}
          onOpenDesktopEditor={desktopEditorUrl ? () => {
            void flushEditing().then(() => {
              cancelPreviewRead();
              rootRef.current?.querySelectorAll("video").forEach((v) => v.pause());
              setShuttleSpeed(0);
              setMode("manual");
              setProjectEditor(false);
            }).catch((err) => setStatus(formatError(err)));
          } : undefined}
        />
      )}

      {desktopEditorUrl && (desktopEditorOpened || desktopEditorVisible) && (
        <iframe
          ref={desktopEditorFrame}
          className="ave-desktop-editor"
          title="AVE 手动剪辑"
          hidden={!desktopEditorVisible}
          src={desktopEditorUrl + "#session=" + editorSession}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-downloads"
          allow="fullscreen"
        />
      )}

      <main className="ave-body" hidden={desktopEditorVisible}>
        {<AppNavRail
            homeActive={
              agentTab === "stream" &&
              !settingsOpen &&
              !paletteOpen &&
              !deliveryOpen
            }
            accountActive={agentTab === "models"}
            connected={connected}
            status={status}
            onHome={() => {
              setShowRail(true);
              setAgentTab("stream");
              setPaletteOpen(false);
              setSettingsOpen(false);
              setDeliveryOpen(false);
              if(mode==="manual") {setShowAgent(true);setAgentTab("stream");}
              setMaximizedPane("none");
            }}
            onSearch={() => setPaletteOpen(true)}
            onSettings={() => setSettingsOpen(true)}
            onAccount={() => {setAgentTab("models");setShowAgent(true);}}
          />}
        <div className="ave-rail-slot" hidden={!showRail}>
          <ProjectRail
            client={clientRef.current}
            onRenameProject={async (project, title) => {
              const client = clientRef.current;
              if (!client) throw new Error("后台尚未连接");
              await client.call("video.v1.rename_project", {
                requestId: nextReqId("rename-project"),
                projectId: project.projectId,
                expectedRevision: project.revision,
                expectedTitle: project.title,
                title,
              });
              const cached = projectCache.current.get(project.projectId);
              if (cached) rememberProject({ ...cached, title });
              setProjects((await client.listProjects()).projects);
              if (selectedProject.current === project.projectId)
                await refreshProject(project.projectId);
            }}
            inspector={
              <SourceProperties
                asset={selectedAsset}
                metadata={selectedMetadata}
                start={startSec}
                duration={durSec}
                onStart={(value) => {
                  setStartSec(value);
                  setDirtyTrim(true);
                }}
                onDuration={(value) => {
                  setDurSec(value);
                  setDirtyTrim(true);
                }}
                onSubmit={() => void handleSubmitTrimPlan()}
                submitting={submitting}
              />
            }
            width={undefined}
            mode={mode}
            conversationId={conversationId}
            onSelectConversation={(id, projectId) =>
              void selectConversation(id, projectId).catch((error) =>
                setStatus(formatError(error)),
              )
            }
            onCreateConversation={(projectId) =>
              void handleCreateConversation(projectId)
            }
            creatingProject={creatingProject}
            creatingConversation={creatingConversation}
            creatingConversationProject={creatingConversationProject}
            onOpenWorkspace={(projectId = snapshot?.projectId) =>
              projectId &&
              void window.aveDesktop
                ?.openWorkspace?.(projectId)
                .catch((error) => setStatus(formatError(error)))
            }
            canOpenWorkspace={Boolean(window.aveDesktop?.openWorkspace)}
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
            onSelectAsset={openSourcePreview}
            thumbnails={thumbnails}
            assetMetadataMap={assetMetadataMap}
            uploading={uploading}
            uploadProgress={uploadProgress}
            onUploadFile={(file) => void handleUploadFile(file)}
            onAddPersonAsset={openPersonDialog ? () => openPersonDialog() : undefined}
            onAnalyzeCuts={() => void handleAnalyzeCuts()}
            onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
            analyzingMedia={analyzingMedia}
          />
          <ResizeHandle
            axis="x"
            ariaLabel="调整左侧素材栏宽度"
            onDelta={(dx) =>
              setRailWidth((w) => Math.max(180, Math.min(420, w + dx)))
            }
            onReset={() => setRailWidth(220)}
          />
        </div>

        <div className="ave-center" hidden={mode === "ai" && !showAgent}>
          {editing.current && snapshot && clientRef.current && <>
            <div className="ave-edit-view-select">
              <button className="ghost" aria-pressed={!viewSource} onClick={()=>{sourceVideoRef.current?.pause();programVideoRef.current?.pause();setViewSource(false);}}>工程预览</button>
              <button className="ghost" aria-pressed={viewSource} onClick={()=>setViewSource(true)}>源片监视器</button>
            </div>
            <SharedTimeline key={snapshot.projectId} client={clientRef.current} snapshot={snapshot} mode={mode} editing={editing} chat={conversationId}
              selectedAsset={selectedAsset} metadata={assetMetadataMap} showTimeline={showTimeline} visible={!viewSource && !desktopEditorVisible}
              onChat={()=>{setAgentTab("stream");setShowAgent(true);setCompactPreview(false);
                requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>(".ave-composer textarea")?.focus());}}
              onTakeOver={()=>{void flushEditing().then(()=>switchMode("manual")).catch(e=>setStatus(formatError(e)));}}
              onExport={()=>setRenderDialog(true)} onReplan={async c=>{
                const previous=snapshot.planningRuns?.find(r=>r.runId===c.runId && r.conversationId===conversationId);
                if(!previous?.prompt) throw new Error("原请求不在当前聊天记录中，请重新输入要求");
                await handleSendComposer(previous.prompt,undefined,c.scope);
              }} onCancel={j=>void handleJobControl(j,"cancel")}
              onInsert={async()=>{if(!selectedAsset || !clientRef.current)return;
                const d=await clipDraft(clientRef.current,snapshot,selectedAsset,readTrimRange(startSec,durSec)),c=d.trimOperations[0]!;
                await editing.change({action:"edit",changes:[{kind:"insert",clipId:nextReqId("clip"),source:c.source,sourceRange:c.sourceRange}]});}}/>
          </>}
          <div className="ave-source-workspace" hidden={!!editing.current && !viewSource}>
          <MonitorDeck
            mode={mode}
            onClosePreview={() => {
              cancelPreviewRead();
              programVideoRef.current?.pause();
              sourceVideoRef.current?.pause();
              setShowAgent(false);
              setCompactPreview(false);
            }}
            inspectionTime={
              reviewPlan?.plan.trimOperations[0]
                ? Number(
                    reviewPlan.plan.trimOperations[0].sourceRange.start.num,
                  ) /
                  Number(
                    reviewPlan.plan.trimOperations[0].sourceRange.start.den,
                  )
                : undefined
            }
            sourceRequest={sourceRequest}
            previewPlan={snapshot?.plans.find(
              (plan) => plan.planHash === previewJob?.planHash,
            )}
            onThumbnail={captureThumbnail}
            onImport={() =>
              document
                .querySelector<HTMLInputElement>('input[type="file"]')
                ?.click()
            }
            onShowModels={() => {
              setShowAgent(true);
              setAgentTab("models");
            }}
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
            sceneCuts={
              selectedAsset
                ? (sceneCutsMap[selectedAsset.assetId] ?? null)
                : null
            }
            onSelectCut={(ptsSec) => {
              seekSource(ptsSec);
              setStartSec(secondsToCleanString(ptsSec));
              setDirtyTrim(true);
            }}
            onViewChange={setMonitorView}
            rightTab={rightTab}
            onRightTabChange={setRightTab}
            previewUrl={previewUrl}
            previewLabel={previewLabel}
            previewRead={previewRead}
            onLeaveProgram={cancelPreviewRead}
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

          </div>
          <div
            className="ave-timeline-slot"
            hidden={!!editing.current || mode !== "manual" || !showTimeline}
          >
            <RetainedView active={mode === "manual" && showTimeline}>
              <ResizeHandle
                axis="y"
                ariaLabel="调整底部时间线高度"
                onDelta={(dy) =>
                  setTimelineHeight((h) => Math.max(170, Math.min(400, h - dy)))
                }
                onReset={() => setTimelineHeight(232)}
              />
              <TimelineDeck
                reviewPlan={reviewPlan?.plan}
                reviewStatus={
                  snapshot?.approvals.find(
                    (a) => a.approvalId === reviewPlan?.approvalId,
                  )?.status
                }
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
                sceneCuts={
                  selectedAsset
                    ? (sceneCutsMap[selectedAsset.assetId] ?? null)
                    : null
                }
                waveform={
                  selectedAsset
                    ? (waveformMap[selectedAsset.assetId] ?? null)
                    : null
                }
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
                  setA1GainMilli((current) =>
                    nextSequenceGain(current === "0" ? undefined : current),
                  )
                }
                onSelectObjectTrack={() => setRightTab("object")}
                onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
                onAnalyzeCuts={() => void handleAnalyzeCuts()}
                analyzingMedia={analyzingMedia}
                sequence={sequenceView.view.clips}
                sequenceRate={sequenceView.view.rate}
                sequenceTotalSec={sequenceView.view.totalSec}
                sequenceError={
                  sequenceError || sequenceView.error || sequenceLockNotice
                }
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
                    prev
                      ? { ...prev, corner: nextOverlayCorner(prev.corner) }
                      : prev,
                  )
                }
                onSequenceOverlayStartChange={setSequenceOverlayStart}
                onCycleSequenceOverlaySize={() =>
                  setSequenceOverlay((prev) =>
                    prev
                      ? {
                          ...prev,
                          sizePercent: nextOverlaySize(prev.sizePercent),
                        }
                      : prev,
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
                onToggleSequenceCaptions={() =>
                  setSequenceCaptionsOpen((v) => !v)
                }
                sequenceCaptionMode={sequenceCaptionMode}
                onSequenceCaptionModeChange={(mode) =>
                  setSequenceCaptionMode(mode)
                }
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
                                rotation: nextSequenceRotation(
                                  clip.framing?.rotation,
                                ),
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
            </RetainedView>
          </div>
        </div>

        <div
          className="ave-agent-slot"
          hidden={mode === "manual" && !showAgent}
        >
          <ResizeHandle
            axis="x"
            ariaLabel="调整视频与对话面板宽度"
            onDelta={(dx) =>
              setAgentWidth((w) => Math.max(300, Math.min(720, w - dx)))
            }
            onReset={() => setAgentWidth(330)}
          />
          <AgentDock
            key={`${snapshot?.projectId ?? "empty"}/${conversationId}`}
            draftKey={`${snapshot?.projectId ?? "empty"}/${conversationId}`}
            onOpenSource={openSourcePreview}
            onOpenArtifact={(job) => {
              setViewSource(true);
              setShowAgent(true);
              setCompactPreview(true);
              void handleDownloadJobArtifact(job);
            }}
            capabilities={capabilities}
            capabilitiesError={capabilitiesError}
            onRefreshCapabilities={() => {
              setCapabilitiesError("");
              void clientRef.current
                ?.getCapabilities()
                .then((value) => {
                  setCapabilities(value);
                  setCapabilitiesError("");
                })
                .catch((error) =>
                  setCapabilitiesError(
                    `读取运行条件失败：${formatError(error)}`,
                  ),
                );
            }}
            onRefreshRun={() => {
              if (snapshot)
                void refreshProject(snapshot.projectId).catch((error) =>
                  setStatus(formatError(error)),
                );
            }}
            onChooseAsset={(assetId) => {
              setSourceConfirmed(false);
              openSourcePreview(assetId);
            }}
            watchingProgram={Boolean(!editing.current && previewJob && monitorView === "program")}
            sourceConfirmed={sourceConfirmed}
            onConfirmSource={() => setSourceConfirmed(true)}
            onInspectApproval={(approval, adjust) =>
              void inspectApproval(approval, adjust)
            }
            width={undefined}
            hideComposer={false}
            scopeControl={editing.current && <div className="ave-scope-control">
              工程 v{editing.current.version} · {editing.scope.range ? `${secondsToCleanString(rationalToSeconds(editing.scope.range.start))}–${secondsToCleanString(rationalToSeconds(editing.scope.range.start)+rationalToSeconds(editing.scope.range.duration))} 秒` : "整个当前序列"}
              {!!editing.scope.clipIds.length && <> · {editing.scope.clipIds.length} 个片段 <button aria-label="清除 Agent 选区" onClick={()=>editing.setScope({clipIds:[]})}>清除</button></>}
            </div>}
            conversationOnly={true}
            onOpenConversation={() => switchMode("ai")}
            focused={focusedPane === "agent"}
            onFocus={() => setFocusedPane("agent")}
            tab={agentTab}
            onTabChange={setAgentTab}
            client={clientRef.current}
            desktopBridge={window.aveDesktop}
            onAddPersonAsset={openPersonDialog}
            snapshot={
              snapshot
                ? {
                    ...snapshot,
                    planningRuns: snapshot.planningRuns?.filter(
                      (run) =>
                        (run.conversationId ?? "legacy") === conversationId,
                    ),
                  }
                : null
            }
            selectedAsset={selectedAsset}
            startSec={startSec}
            durSec={durSec}
            queue={queue}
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
            messages={
              messages.filter(message => message.projectId === snapshot?.projectId &&
                ((message.conversationId ?? "legacy") === conversationId))
            }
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
            onSteerRun={handleSteerRun}
            queuedMessages={queuedMessages.filter(
              (message) =>
                (message.input?.conversationId ?? "legacy") === conversationId,
            )}
            onQueueFollowUp={(text) => {
              if (!snapshot || parseComposerCommand(text).kind !== "prompt")
                throw new Error("排队仅接受自然语言追问，快捷命令请直接执行。");
              const bound = snapshot.planningRuns?.find(
                (run) => run.runId === activeRunId,
              );
              const model = bound?.model;
              if (!model)
                throw new Error("无法确认本轮模型，请在规划结束后重新发送。");
              const input: StartPlanningRunInput = {
                requestId: nextReqId("queued"),
                projectId: snapshot.projectId,
                ...(conversationRef.current.id !== "legacy"
                  ? { conversationId: conversationRef.current.id }
                  : {}),
                model,
                prompt: text,
                ...(bound.scope ? { objectEditScope: bound.scope } : {}),
                ...(conversationRef.current.id !== "legacy" && editing.value ? {
                  editing: {baseVersion:editing.current?.version ?? 0,scope:editing.scope}
                }:{}),
              };
              setQueuedMessages((prev) => [
                ...prev,
                { id: input.requestId, text, input, afterRunId: activeRunId },
              ]);
            }}
            onSendQueuedNow={(id) => {
              const target = queuedMessages.find((m) => m.id === id);
              if (!target) return;
              setQueuedMessages((prev) => prev.filter((m) => m.id !== id));
              void handleSteerRun(target.text);
            }}
            onRemoveQueued={(id) =>
              setQueuedMessages((prev) => prev.filter((m) => m.id !== id))
            }
            onSendComposer={handleSendComposer}
            policies={policies}
            planningModel={planningModel}
            onPlanningModelChange={(key) => {
              setPlanningModel(key);
              if (snapshot)
                try {
                  localStorage.setItem(
                    `ave.planningModel.${snapshot.projectId}`,
                    key,
                  );
                } catch {}
            }}
            onPoliciesChange={(next) => {
              policyCache.current.set(next.projectId, next);
              if (next.projectId === selectedProject.current) setPolicies(next);
            }}
            onSavePolicy={async (provider, modelId, location) => {
              const client = clientRef.current;
              if (!client || !snapshot) return;
              const existing = policies?.projectId === snapshot.projectId
                ? policies.policies.find(p => p.provider === provider && p.modelId === modelId) : undefined;
              try {
                await client.call("video.v1.set_model_policy", {
                  requestId: nextReqId("mp"), projectId: snapshot.projectId,
                  policy: enablePlanningPolicy(provider, modelId, location, existing),
                  expectedPolicy: existing,
                });
              } finally {
                await refreshPolicies(snapshot.projectId);
              }
              setStatus(`已登记模型策略 ${provider}/${modelId}`);
            }}
            onSetPreview={async (previous, destination) => {
              const client = clientRef.current;
              if (!client || !snapshot) throw new Error("项目连接已关闭，请重新连接。");
              const policy = { ...previous };
              if (destination) policy.framePreviewDestination = destination;
              else delete policy.framePreviewDestination;
              try {
                await client.call("video.v1.set_model_policy", {
                  requestId: nextReqId("frames"), projectId: snapshot.projectId,
                  policy, expectedPolicy: previous,
                });
              } finally {
                await refreshPolicies(snapshot.projectId);
              }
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
              setStatus(
                allow ? "已允许此项目使用云模型" : "已关闭此项目云模型许可",
              );
            }}
          />
        </div>
      </main>

      {personDraft && (
        <PersonAssetDialog key={JSON.stringify([personDraft.projectId, personDraft.conversationId, personDraft.run?.runId])}
          open={showPersonDialog && personDraft.projectId === snapshot?.projectId && personDraft.conversationId === conversationId}
          projectTitle={personDraft.projectTitle} scopeNotice={personContinuation.notice} continueLabel={personContinuation.label}
          initialText={personDraft.run?.prompt
            ? `请根据下面的剪辑要求画出单独的人物，保留全身和需要的姿势。背景透明，输出 PNG，画面只包含人物。\n\n${personDraft.run.prompt}`.slice(0, 2000)
            : "请生成一张透明背景的全身人物 PNG。人物外观、姿势和光线："}
          onOpenChatGpt={async () => {
            if (window.aveDesktop?.openExternal) await window.aveDesktop.openExternal("https://chatgpt.com/");
            else window.open("https://chatgpt.com/", "_blank", "noopener,noreferrer");
          }}
          onBusy={busy => { importingPerson.current = busy; }}
          onImport={async file => {
            if (personDraft.conversationId !== conversationRef.current.id)
              throw new Error("请回到发起请求的聊天导入人物图片。");
            return (await importProjectFile(personDraft.projectId, file)).assetId;
          }}
          onContinue={personDraft.run?.prompt && !personContinuation.blocked ? async assetId => {
            if (personDraft.projectId !== selectedProject.current ||
                personDraft.conversationId !== conversationRef.current.id)
              throw new Error("请回到添加人物素材的原聊天继续编辑。");
            await handleSendComposer(`${personDraft.run!.prompt}\n使用刚导入的人物透明图片，素材 ID 为 ${assetId}。`,
              undefined, personContinuation.scope, personDraft.run);
          } : undefined}
          onClose={() => setShowPersonDialog(false)} />
      )}

      <footer className="ave-statusbar" hidden={desktopEditorVisible}>
        <span className="ave-shortcuts">
          {mode === "ai" ? "审片" : "精剪"} ·{" "}
          {tabSwitch ? "F6 切换 · " : ""}Space 播放 · I / O 入出点 · ⌘K 命令
        </span>
        <span role="status" className="ave-live-status" title={status}>
          {status}
        </span>
      </footer>
      <SettingsDialog
        tabSwitch={tabSwitch}
        onTabSwitchChange={setTabSwitch}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        connected={connected}
        capabilities={capabilities}
        onModels={() => {
          setSettingsOpen(false);
          setShowAgent(true);
          setAgentTab("models");
        }}
      />
      <DeliveryDialog
        open={deliveryOpen}
        onClose={() => setDeliveryOpen(false)}
        snapshot={snapshot}
        onDecide={(a, decision) => void handleDecideApproval(a, decision)}
        onPreview={(j) => void handleDownloadJobArtifact(j)}
        onSave={(j) => void handleDownloadJobArtifact(j, true)}
      />
      <RemoteDevicesDialog
        open={remoteDevicesOpen}
        onClose={() => setRemoteDevicesOpen(false)}
        client={connected ? clientRef.current : null}
        wsUrl={daemonWsUrl}
        projects={projects}
        activeProjectId={snapshot?.projectId ?? null}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={paletteCommands}
        client={connected ? clientRef.current : null}
        current={snapshot}
        recent={recentDestinations.current}
        onNavigate={(projectId, chatId) => {
          switchMode("ai");
          setAgentTab("stream");
          setCompactPreview(false);
          const selected = chatId ? selectConversation(chatId, projectId) : selectProject(projectId);
          void selected.catch(error => setStatus(formatError(error)));
        }}
      />
    </div>
  );
}
