/**
 * Browser entry for the studio benchmark: mounts the real rail + agent dock into
 * a DOM and replays the studio's update pattern (streamed appends and periodic
 * snapshot churn) so *incremental* render cost is what gets measured.
 *
 * Bundled by `run.ts` and executed inside Chromium; exposes `window.__studioBench`.
 */
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { AgentDock, type LocalAgentMessage } from "../../apps/web/src/components/AgentDock.js";
import { ProjectRail } from "../../apps/web/src/components/ProjectRail.js";
import { AppNavRail } from "../../apps/web/src/components/AppNavRail.js";
import { TimelineDeck } from "../../apps/web/src/components/TimelineDeck.js";
import { groupRunEvents, type GroupedRunEvents } from "../../apps/web/src/workbench-state.js";
import { buildStudioFixture, type StudioFixture, type StudioFixtureOptions } from "./fixture.js";

const noop = (): void => {};

interface ScrollProbe {
  found: boolean;
  overflows: boolean;
  lastCardHeight: number;
  lastCardVisible: boolean;
  lastCardClass: string;
  extent: number;
}

/** Fresh mounts sampled for the mount statistics (min = least-noise estimate). */
const MOUNT_SAMPLES = 5;

type RailProps = React.ComponentProps<typeof ProjectRail>;
type AgentProps = React.ComponentProps<typeof AgentDock>;
type TimelineProps = React.ComponentProps<typeof TimelineDeck>;

interface BenchOptions {
  fixture: Partial<StudioFixtureOptions>;
  steps: number;
  warmup: number;
  /** Every N append steps the daemon pushes a new snapshot whose job array is rebuilt. */
  snapshotChurnEvery: number;
  /** Every N append steps one more assistant message arrives. */
  messageAppendEvery: number;
}

/** Update kinds are cycled so each surface has its own measured median. */
type UpdateKind = "append" | "seek" | "churn" | "type";

interface BenchResult {
  mountMs: number;
  mountMedianMs: number;
  liveMountMs: number;
  updates: number[];
  kinds: UpdateKind[];
  seekIndices: number[];
  appendIndices: number[];
  churnIndices: number[];
  typeIndices: number[];
  guard: {
    assetCards: number;
    jobCards: number;
    messageRows: number;
    hasLatestMessage: boolean;
    hasOldestSettled: boolean;
    hasNewestSettled: boolean;
    hasJobTotalText: boolean;
    hasActionableJobs: boolean;
    approvalCards: number;
    suggestionItems: number;
    suggestionHidden: number;
    insertionWorked: boolean;
    streamScroll: ScrollProbe;
    stickyFollow: { found: boolean; visible: boolean };
    extentBeforeWalk: number;
    streamCvTop: { withCv: string[]; withoutCv: string[]; same: boolean };
    streamCvBottom: { withCv: string[]; withoutCv: string[]; same: boolean };
    streamExtentAfterWalk: number;
    railScroll: ScrollProbe;
    railCardsAfterLoad: number;
    railCv: { withCv: string[]; withoutCv: string[]; same: boolean };
    railClicks: number;
    oldestMessageReachable: boolean;
    messageClicks: number;
    cutMarkers: number;
    waveformBars: number;
    expandedRows: number;
    fullJobCards: number;
    fullJobCardsInitial: number;
    jobsTabClicks: number;
    jobsTabMs: number;
    approvalsTabMs: number;
    fullApprovalCards: number;
    refreshedCutMarkers: number;
    refreshedWaveformBars: number;
    refreshedCutTarget: number;
    refreshedBarTarget: number;
    latestMessage: string;
  };
}

function railProps(fx: StudioFixture): RailProps {
  return {
    width: 268,
    focused: true,
    onFocus: noop,
    connected: true,
    status: "已连接",
    projects: fx.railProjects,
    snapshot: fx.snapshot,
    newTitle: "",
    onNewTitleChange: noop,
    onCreateProject: noop,
    onSelectProject: noop,
    selectedAssetId: fx.snapshot.assets[0]!.assetId,
    onSelectAsset: noop,
    assetMetadataMap: fx.metadata,
    uploading: false,
    uploadProgress: "",
    onUploadFile: noop,
    onAnalyzeCuts: noop,
    onAnalyzeWaveform: noop,
    analyzingMedia: false,
  };
}

function agentProps(
  fx: StudioFixture,
  queue: AgentProps["queue"],
  snapshot: AgentProps["snapshot"],
  runEvents: AgentProps["runEvents"],
  messages: LocalAgentMessage[],
  tab: AgentProps["tab"] = "stream",
): AgentProps {
  return {
    width: 380,
    focused: false,
    onFocus: noop,
    tab,
    onTabChange: noop,
    client: null,
    snapshot,
    selectedAsset: fx.snapshot.assets[0],
    startSec: "0",
    durSec: "2",
    queue,
    onDecideApproval: noop,
    onRevokeApproval: noop,
    onCancelJob: noop,
    onRetryJob: noop,
    onSaveJobArtifact: noop,
    onDownloadJobArtifact: noop,
    onInspectQa: noop,
    messages,
    runId: "run-bench",
    runState: "running",
    runStartedAt: 1_700_000_000_000,
    runEvents,
    runQuestions: [],
    onAnswerQuestion: noop,
    onStopRun: noop,
    onSteerRun: noop,
    queuedMessages: [],
    onQueueFollowUp: noop,
    onSendQueuedNow: noop,
    onRemoveQueued: noop,
    onSendComposer: noop,
    policies: null,
    onSavePolicy: async () => {},
    onSetPreview: async () => {},
    onRemovePolicy: async () => {},
    onToggleCloudModels: async () => {},
  };
}

function timelineProps(
  fx: StudioFixture,
  playheadSec: number,
  analysis?: { cuts: TimelineProps["sceneCuts"]; waveform: TimelineProps["waveform"] },
): TimelineProps {
  return {
    // Keep the benchmark on the current public timeline props, with an empty authoring sequence.
    a1GainMilli: "0",
    onCycleA1Gain: noop,
    sequence: [],
    sequenceRate: null,
    sequenceTotalSec: 0,
    sequenceError: "",
    sequenceBusy: false,
    onAppendSequenceClip: noop,
    onRemoveSequenceClip: noop,
    onClearSequence: noop,
    onSubmitSequence: noop,
    onEstimateSequence: noop,
    sequenceTransition: "none",
    onSequenceTransitionChange: noop,
    sequenceTransitionSeconds: "0.4",
    sequenceTransitionAudio: "constantGain",
    onSequenceTransitionSecondsChange: noop,
    onSequenceTransitionAudioChange: noop,
    sequenceOutputFrame: "source",
    onSequenceOutputFrameChange: noop,
    sequenceQuality: "default",
    sequenceOutputLoudness: "off",
    sequenceCaptionSidecar: "none",
    sequenceKeyframe: "auto",
    sequenceBitrateCap: "auto",
    sequenceIntraOnly: false,
    sequencePixelAspect: "auto",
    sequenceH264Level: "auto",
    onSequenceQualityChange: noop,
    onSequenceOutputLoudnessChange: noop,
    onSequenceCaptionSidecarChange: noop,
    onSequenceKeyframeChange: noop,
    onSequenceBitrateCapChange: noop,
    onSequenceIntraOnlyChange: noop,
    onSequencePixelAspectChange: noop,
    onSequenceH264LevelChange: noop,
    sequenceOutputScaling: "fit",
    onSequenceOutputScalingChange: noop,
    sequenceAudio: true,
    onSequenceAudioChange: noop,
    sequenceAudioChannels: "mix",
    onSequenceAudioChannelsChange: noop,
    sequenceDeliveryRate: "grid",
    onSequenceDeliveryRateChange: noop,
    sequenceOutputMedia: "video",
    onSequenceOutputMediaChange: noop,
    sequenceRangeStart: "",
    sequenceRangeLength: "",
    onSequenceRangeStartChange: noop,
    onSequenceRangeLengthChange: noop,
    sequenceRangeSummary: "",
    sequenceRangeSource: "",
    sequenceMarkIn: null,
    sequenceMarkOut: null,
    sequenceMarkError: "",
    onMarkSequenceIn: noop,
    onMarkSequenceOut: noop,
    onClearSequenceMarks: noop,
    sequenceFrameRate: "source",
    onSequenceFrameRateChange: noop,
    sequenceOverlay: null,
    onAddSequenceOverlay: noop,
    onRemoveSequenceOverlay: noop,
    onCycleSequenceOverlayCorner: noop,
    onCycleSequenceOverlaySize: noop,
    onCycleSequenceOverlayFade: noop,
    onSequenceOverlayStartChange: noop,
    onToggleSequenceMute: noop,
    onCycleSequenceGain: noop,
    onCycleSequenceSpeed: noop,
    onToggleSequenceReverse: noop,
    onToggleSequenceHold: noop,
    onMoveSequenceClip: noop,
    onUndoSequence: noop,
    onRedoSequence: noop,
    sequenceUndoLabel: "",
    sequenceRedoLabel: "",
    sequenceRangesOpen: false,
    onToggleSequenceRanges: noop,
    sequenceFadesOpen: false,
    onToggleSequenceFades: noop,
    sequenceRazorSec: "",
    onSequenceRazorSecChange: noop,
    onSplitSequence: noop,
    onCycleSequenceFade: noop,
    onSequenceTransitionInChange: noop,
    onSequenceTransitionLengthChange: noop,
    sequenceCaptionsOpen: false,
    onToggleSequenceCaptions: noop,
    sequenceCaptionMode: "metadata",
    onSequenceCaptionModeChange: noop,
    sequenceCaptionStyle: { anchor: "bottom", size: "medium" },
    onSequenceCaptionStyleChange: noop,
    onSequenceCaptionChange: noop,
    onAddSequenceCaption: noop,
    onRemoveSequenceCaption: noop,
    onSequenceRangeChange: noop,
    onSequenceFramingChange: noop,
    onCycleSequenceRotation: noop,
    burnInSubtitles: false,
    height: 240,
    focused: true,
    onFocus: noop,
    selectedAsset: fx.snapshot.assets[0],
    selectedMetadata: fx.metadata[fx.selectedAssetId] ?? null,
    mediaDurationSec: fx.mediaDurationSec,
    playheadSec,
    onSeek: noop,
    startSec: "0",
    durSec: "2",
    onTrimRangeChange: noop,
    sceneCuts: analysis?.cuts ?? fx.sceneCuts,
    waveform: analysis?.waveform ?? fx.waveform,
    objectEdits: fx.objectEdits,
    renderBarState: "green",
    zoom: 1,
    onZoomChange: noop,
    snapEnabled: true,
    onToggleSnap: noop,
    markers: fx.markers,
    onAddMarker: noop,
    v1Visible: true,
    v1Locked: false,
    a1Muted: false,
    a1Solo: false,
    onToggleV1Visible: noop,
    onToggleV1Locked: noop,
    onToggleA1Muted: noop,
    onToggleA1Solo: noop,
    onSelectObjectTrack: noop,
    onAnalyzeWaveform: noop,
    onAnalyzeCuts: noop,
    analyzingMedia: false,
  };
}

// Independent reference for the incremental grouping in workbench-state: the
// projection must be identical to a straight scan of the whole event array.
function referenceGroups(events: readonly AgentProps["runEvents"][number][]): string {
  const parts: string[] = [];
  let bucket: string[] = [];
  const flush = () => {
    if (bucket.length === 0) return;
    parts.push(`grp:${bucket[0]}|${bucket.length}`);
    bucket = [];
  };
  for (const ev of events) {
    const terminal = ev.type === "run.settled" || ev.type === "run.failed" || ev.type === "run.interrupted";
    if (terminal) {
      flush();
      parts.push(`term:${ev.eventId}|${ev.type}`);
    } else {
      bucket.push(ev.eventId);
    }
  }
  flush();
  return parts.join(",");
}

function signature(groups: GroupedRunEvents[]): string {
  return groups
    .map((g) =>
      g.terminal ? `term:${g.events[0]!.eventId}|${g.label}` : `grp:${g.events[0]!.eventId}|${g.events.length}`,
    )
    .join(",");
}

// Covers the append fast path, a re-published equal prefix and a fully
// divergent array (the cache must fall back to a fresh scan).
function assertGroupingOracle(fx: StudioFixture): void {
  const all = fx.events;
  // Lengths grow so each call exercises the append fast path, and the last two
  // probes have a broken prefix at the same (or longer) length — the cache must
  // fall back to a full scan there.
  const tampered = all.slice();
  tampered[5] = all[all.length - 1]!;
  const probes: AgentProps["runEvents"][] = [
    all.slice(0, 100),
    all.slice(0, 150),
    all.slice(0, 151),
    all.slice(0, 400),
    all.slice(0, 401),
    tampered.slice(0, 401),
    all,
    all.slice(0, all.length - 1),
    all.slice(0, all.length - 3),
    all.slice().reverse().slice(0, 50).reverse(),
  ];
  for (const [index, list] of probes.entries()) {
    const actual = signature(groupRunEvents(list));
    const expected = referenceGroups(list);
    if (actual !== expected) {
      throw new Error(
        `groupRunEvents diverged from the reference scan at probe ${index} (len ${list.length})\n` +
          `actual:   ${actual.slice(0, 240)}\nexpected: ${expected.slice(0, 240)}`,
      );
    }
  }
}

// Mirrors the approval-queue filter in App.tsx (objectEdits cross-check).
function approvalQueue(fx: StudioFixture): AgentProps["queue"] {
  return fx.snapshot.approvals.filter(
    (a) =>
      !fx.objectEdits.some(
        (wf) =>
          wf.maskApprovalId !== undefined &&
          (wf.maskApprovalId === a.approvalId ||
            a.requiredInputs.some(
              (input) => input.type === "anchor_approval" && input.id === wf.maskApprovalId,
            )),
      ),
  );
}

async function run(options: BenchOptions): Promise<BenchResult> {
  const fx = buildStudioFixture(options.fixture);
  const queue = approvalQueue(fx);
  const baseRail = railProps(fx);
  const container = document.getElementById("root")!;
  const root: Root = createRoot(container);

  const tabTree = (tab: "jobs" | "approvals") =>
    React.createElement(Studio, {
      rail: baseRail,
      timeline: timelineProps(fx, playheadSec),
      agent: agentProps(fx, queue, fx.snapshot, runEvents, messages, tab),
    });

  let playheadSec = 0;
  const initialProps = () =>
    React.createElement(Studio, {
      rail: baseRail,
      timeline: timelineProps(fx, playheadSec),
      agent: agentProps(fx, queue, fx.snapshot, [], fx.messages.slice(0, 60)),
    });

  // Mount cost is a single measurement of a JIT-cold path, so take the median of
  // a few fresh mounts; the live session then runs on its own root.
  const mountTimes: number[] = [];
  for (let i = 0; i < MOUNT_SAMPLES; i += 1) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const sampleRoot = createRoot(host);
    const start = performance.now();
    flushSync(() => sampleRoot.render(initialProps()));
    mountTimes.push(performance.now() - start);
    flushSync(() => sampleRoot.unmount());
    host.remove();
  }
  mountTimes.sort((a, b) => a - b);
  const mountMs = mountTimes[0]!;
  const mountMedianMs = mountTimes[Math.floor(mountTimes.length / 2)]!;

  const mountStart = performance.now();
  flushSync(() => root.render(initialProps()));
  const liveMountMs = performance.now() - mountStart;

  const updates: number[] = [];
  const kinds: UpdateKind[] = [];
  const seekIndices: number[] = [];
  const appendIndices: number[] = [];
  const churnIndices: number[] = [];
  const typeIndices: number[] = [];
  const churnedJob = fx.snapshot.jobs[7]!;
  // Typing drives the real composer: the mention autocomplete filters the whole
  // asset list on every keystroke.
  const setComposer = (value: string): void => {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent 剪辑指令"]');
    if (!textarea) throw new Error("composer textarea not found");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  };
  let typingIndex = 0;
  let snapshot: AgentProps["snapshot"] = fx.snapshot;
  let messages = fx.messages.slice(0, Math.max(1, fx.messages.length - 10));
  const baseEventCount = Math.max(1, fx.events.length - options.steps);
  let eventCount = baseEventCount;
  // The stream array keeps its identity unless an event actually arrives — the
  // studio only replaces it when the daemon pushes a new event.
  let runEvents = fx.events.slice(0, eventCount);
  let appendStep = 0;

  for (let step = 1; step <= options.steps; step += 1) {
    const kind: UpdateKind =
      step % 4 === 0 ? "churn" : step % 4 === 1 ? "append" : step % 4 === 2 ? "seek" : "type";
    // Props are rebuilt the way the studio does: a new playhead number, a grown
    // event array, or a re-published snapshot (same job objects, one changed).
    if (kind === "seek") {
      playheadSec = Number(((playheadSec + 37.5) % fx.mediaDurationSec).toFixed(3));
    } else {
      appendStep += 1;
      eventCount = Math.min(fx.events.length, eventCount + 1);
      runEvents = fx.events.slice(0, eventCount);
      if (appendStep % options.messageAppendEvery === 0) {
        messages = fx.messages.slice(0, messages.length + 1);
      }
      if (kind === "churn" && appendStep % options.snapshotChurnEvery < 3) {
        snapshot = {
          ...fx.snapshot,
          revision: String(step),
          jobs: fx.snapshot.jobs.map((j) =>
            j.jobId === churnedJob.jobId ? { ...j, revision: String(step) } : j,
          ),
        };
      }
    }
    if (kind === "type") {
      // "@" matches every asset (the worst case), then the query narrows.
      const typed = typingIndex % 3 === 0 ? "@" : typingIndex % 3 === 1 ? "@素材-00" : "@素材-000";
      typingIndex += 1;
      const start = performance.now();
      setComposer(typed);
      const elapsed = performance.now() - start;
      updates.push(elapsed);
      kinds.push(kind);
      typeIndices.push(updates.length - 1);
      continue;
    }
    const nextTimeline = timelineProps(fx, playheadSec);
    const nextAgent = agentProps(fx, queue, snapshot, runEvents, messages);
    const start = performance.now();
    flushSync(() =>
      root.render(
        React.createElement(Studio, { rail: baseRail, timeline: nextTimeline, agent: nextAgent }),
      ),
    );
    const elapsed = performance.now() - start;
    updates.push(elapsed);
    kinds.push(kind);
    if (kind === "seek") seekIndices.push(updates.length - 1);
    else if (kind === "append") appendIndices.push(updates.length - 1);
    else churnIndices.push(updates.length - 1);
  }

  const stickyFollow = (() => {
    const panel = container.querySelector<HTMLElement>(".ave-agent-stream");
    if (!panel) return { found: false, visible: false };
    const cards = panel.querySelectorAll<HTMLElement>(".ave-stream-card");
    const last = cards[cards.length - 1];
    if (!last) return { found: false, visible: false };
    const cardRect = last.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    return {
      found: true,
      visible: cardRect.bottom > panelRect.top && cardRect.bottom <= panelRect.bottom + 12,
    };
  })();

  // Scroll sanity: content-visibility skips layout for offscreen cards, so the
  // scrolled-in rendering and the scroll extent are exactly what the DOM guards
  // cannot see. Scroll each panel to its end and check the last card is really
  // laid out (non-degenerate box) and inside the panel's rect.
  const nextFrames = (count: number) =>
    new Promise<void>((resolve) => {
      const tick = (left: number) => (left <= 0 ? resolve() : requestAnimationFrame(() => tick(left - 1)));
      tick(count);
    });
  const scrollProbe = async (panelSel: string, cardSel: string): Promise<ScrollProbe> => {
    const panel = container.querySelector<HTMLElement>(panelSel);
    if (!panel) return { found: false, overflows: false, lastCardHeight: 0, lastCardVisible: false, lastCardClass: "", extent: 0 };
    const overflows = panel.scrollHeight > panel.clientHeight + 8;
    panel.scrollTop = panel.scrollHeight;
    // content-visibility renders a card once the browser considers it relevant;
    // give it a couple of frames before reading the box.
    await nextFrames(3);
    const cards = panel.querySelectorAll<HTMLElement>(cardSel);
    const last = cards[cards.length - 1];
    if (!last) return { found: false, overflows, lastCardHeight: 0, lastCardVisible: false, lastCardClass: "", extent: Math.round(panel.scrollHeight) };
    const cardRect = last.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const extent = Math.round(panel.scrollHeight);
    return {
      found: true,
      overflows,
      lastCardHeight: Math.round(cardRect.height),
      lastCardVisible: cardRect.bottom > panelRect.top && cardRect.top < panelRect.bottom,
      lastCardClass: last.className,
      extent,
    };
  };
  const streamScroll = await scrollProbe(".ave-agent-stream", ".ave-stream-card");

  // Does the estimated scroll extent converge? Walk the whole conversation the way
  // a reader would (top to bottom, a viewport at a time) and re-measure. With
  // content-visibility the extreme case is: the extent never reaches the real one,
  // which would leave the scrollbar permanently short.
  const extentBeforeWalk = await (async () => {
    const panel = container.querySelector<HTMLElement>(".ave-agent-stream")!;
    panel.scrollTop = 0;
    await nextFrames(2);
    return Math.round(panel.scrollHeight);
  })();
  for (let i = 0; i < 40; i += 1) {
    const panel = container.querySelector<HTMLElement>(".ave-agent-stream");
    if (!panel) break;
    const step = Math.max(120, panel.clientHeight * 0.8);
    if (panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 4) break;
    panel.scrollTop = panel.scrollTop + step;
    await nextFrames(1);
  }
  const streamExtentAfterWalk = await (async () => {
    const panel = container.querySelector<HTMLElement>(".ave-agent-stream")!;
    await nextFrames(2);
    return Math.round(panel.scrollHeight);
  })();
  // Scrolled-in fidelity, automated: content-visibility must not change either the
  // box or the child layout of the cards the reader is looking at, at the top
  // (messages) and the bottom (job/approval previews) of the conversation. Each
  // end is measured with the rule in force, then with an override that turns it
  // off, and the two readings must match.
  // A conversation card can wrap the whole tool/plan list (a 46k px box), so the
  // probe selects by kind and takes the *last* cards of each kind: those are the
  // ones at the bottom of the panel, right where the reader is looking.
  const lastVisibleBoxes = async (cardSel: string, atTop: boolean): Promise<string[]> => {
    const panel = container.querySelector<HTMLElement>(".ave-agent-stream");
    if (!panel) return [];
    panel.scrollTop = atTop ? 0 : panel.scrollHeight;
    // content-visibility decides relevance on the layout after the scroll.
    await nextFrames(3);
    const panelRect = panel.getBoundingClientRect();
    const cards = Array.from(panel.querySelectorAll<HTMLElement>(cardSel)).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.height < 2000 && r.bottom > panelRect.top && r.top < panelRect.bottom;
    });
    return cards.slice(atTop ? 0 : -3).map((el) => {
      const child = el.firstElementChild as HTMLElement | null;
      return `${Math.round(el.getBoundingClientRect().height)}/${child ? Math.round(child.getBoundingClientRect().height) : -1}`;
    });
  };
  const cvOff = document.createElement("style");
  cvOff.textContent =
    ".ave-stream-card, .ave-project-file { content-visibility: visible !important; contain-intrinsic-size: none !important; }";

  const cvFidelity = async (cardSel: string, atTop: boolean) => {
    const withCv = await lastVisibleBoxes(cardSel, atTop);
    document.head.appendChild(cvOff);
    await nextFrames(2);
    const withoutCv = await lastVisibleBoxes(cardSel, atTop);
    cvOff.remove();
    await nextFrames(2);
    return { withCv, withoutCv, same: JSON.stringify(withCv) === JSON.stringify(withoutCv) };
  };
  const streamCvTop = await cvFidelity(".ave-stream-card.assistant, .ave-stream-card.user, .ave-stream-card.system", true);
  const streamCvBottom = await cvFidelity(".ave-stream-card.ave-request", false);

  const railScroll = await scrollProbe(".ave-project-manager", ".ave-project-file");
  const railCv = await (async () => {
    const panel = container.querySelector<HTMLElement>(".ave-project-manager");
    if (!panel) return { withCv: [] as string[], withoutCv: [] as string[], same: false };
    panel.scrollTop = panel.scrollHeight;
    await nextFrames(3);
    const withCv = Array.from(panel.querySelectorAll<HTMLElement>(".ave-project-file"))
      .filter((el) => el.getBoundingClientRect().height > 0)
      .slice(-5)
      .map((el) => {
        const child = el.firstElementChild as HTMLElement | null;
        return `${Math.round(el.getBoundingClientRect().height)}/${child ? Math.round(child.getBoundingClientRect().height) : -1}`;
      });
    document.head.appendChild(cvOff);
    await nextFrames(2);
    const withoutCv = Array.from(panel.querySelectorAll<HTMLElement>(".ave-project-file"))
      .filter((el) => el.getBoundingClientRect().height > 0)
      .slice(-5)
      .map((el) => {
        const child = el.firstElementChild as HTMLElement | null;
        return `${Math.round(el.getBoundingClientRect().height)}/${child ? Math.round(child.getBoundingClientRect().height) : -1}`;
      });
    cvOff.remove();
    await nextFrames(2);
    return { withCv, withoutCv, same: JSON.stringify(withCv) === JSON.stringify(withoutCv) };
  })();

  // Rail reachability: whichever page size the asset bin uses, repeated 载入更多
  // clicks must end with every asset card rendered.
  let railClicks = 0;
  while (railClicks < 30) {
    const more = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("载入更多"),
    );
    if (!more) break;
    flushSync(() => more.click());
    railClicks += 1;
  }
  const railCardsAfterLoad = container.querySelectorAll(".ave-project-file").length;

  // Autocomplete facts: with a bare "@" the suggestion list is at its longest.
  setComposer("@");
  const suggestionItems = container.querySelectorAll(".ave-slash-item").length;
  const suggestionFirst = container.querySelector<HTMLButtonElement>(".ave-slash-item");
  if (suggestionFirst) flushSync(() => suggestionFirst.click());
  const composerAfterInsert =
    container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent 剪辑指令"]')?.value ?? "";
  const insertionWorked = composerAfterInsert.includes("@素材-");
  setComposer("@");
  const composerText = container.querySelector(".ave-agent-dock")?.textContent ?? "";
  const hiddenMatch = /还有\s*(\d+)\s*项匹配/.exec(composerText);
  const suggestionHidden = hiddenMatch ? Number(hiddenMatch[1]) : 0;
  setComposer("");

  const defaultMessageRows = container.querySelectorAll(
    ".ave-stream-card.assistant, .ave-stream-card.user, .ave-stream-card.system",
  ).length;

  // Reachability: the oldest message of the mounted conversation must be one
  // click away ("载入更早"), not dropped.
  const oldestMessageText = messages[0]!.text;
  let messageClicks = 0;
  while (messageClicks < 20) {
    const button = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("载入更早"),
    );
    if (!button) break;
    flushSync(() => button.click());
    messageClicks += 1;
    if ((container.textContent ?? "").includes(oldestMessageText)) break;
  }
  const oldestMessageReachable = (container.textContent ?? "").includes(oldestMessageText);

  // Expansion check: memoised stream chunks must still react to open/collapse.
  const groupHead = container.querySelector<HTMLButtonElement>(".ave-tool-group-head");
  let expandedRows = 0;
  if (groupHead) {
    flushSync(() => groupHead.click());
    expandedRows = container.querySelectorAll(".ave-tool-group-body > div").length;
    flushSync(() => groupHead.click());
  }

  // Counts captured before the staleness render below.
  const preRefreshCutMarkers = container.querySelectorAll(".ave-cut-marker").length;
  const preRefreshWaveformBars = container.querySelectorAll(".ave-waveform-svg *").length;

  // Staleness check: the memoised layers must still pick up changed analysis
  // payloads (fewer cuts / buckets) instead of serving a stale subtree.
  const refreshedCutCount = Math.max(1, Math.floor(fx.options.cuts / 2));
  const refreshedBarCount = Math.max(1, Math.floor(fx.options.waveformBuckets / 2));
  const refreshedCuts = {
    ...fx.sceneCuts,
    cutCount: refreshedCutCount,
    cuts: fx.sceneCuts.cuts.slice(0, refreshedCutCount),
  };
  const refreshedWave = {
    ...fx.waveform,
    bucketCount: refreshedBarCount,
    buckets: fx.waveform.buckets.slice(0, refreshedBarCount),
  };
  flushSync(() =>
    root.render(
      React.createElement(Studio, {
        rail: baseRail,
        timeline: timelineProps(fx, playheadSec, { cuts: refreshedCuts, waveform: refreshedWave }),
        agent: agentProps(fx, queue, snapshot, runEvents, messages),
      }),
    ),
  );
  const afterRefresh = {
    cutMarkers: container.querySelectorAll(".ave-cut-marker").length,
    waveformBars: container.querySelectorAll(".ave-waveform-svg *").length,
  };

  assertGroupingOracle(fx);



  // Completeness and tab-switch cost: measure each tab on its own fresh root so the
  // number is "switch to this tab from the stream", not "unmount whatever the other
  // tab had mounted". Repeated 载入更多 clicks must end with every entry rendered.
  const measureTab = (tab: "jobs" | "approvals") => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const tabRoot = createRoot(host);
    const start = performance.now();
    flushSync(() => tabRoot.render(tabTree(tab)));
    const ms = performance.now() - start;
    const initial = host.querySelectorAll(
      tab === "jobs" ? ".ave-stream-card.job" : ".ave-stream-card.approval",
    ).length;
    let clicks = 0;
    while (clicks < 30) {
      const more = Array.from(host.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").includes("载入更多"),
      );
      if (!more) break;
      flushSync(() => more.click());
      clicks += 1;
    }
    const total = host.querySelectorAll(
      tab === "jobs" ? ".ave-stream-card.job" : ".ave-stream-card.approval",
    ).length;
    const actionable = Boolean(host.querySelector('[data-state="analyzing"], [data-state="rendering_preview"], [data-state="awaiting_review"], [data-state="failed"]'));
    flushSync(() => tabRoot.unmount());
    host.remove();
    return { ms, initial, total, clicks, actionable };
  };
  const jobsTab = measureTab("jobs");
  const approvalsTab = measureTab("approvals");

  const latestMessage = messages[messages.length - 1]!.text;
  const rendered = runEvents;
  const settled = rendered.filter((e) => e.type === "run.settled");
  const text = container.textContent ?? "";
  const guard: BenchResult["guard"] = {
    assetCards: container.querySelectorAll(".ave-project-file").length,
    jobCards: container.querySelectorAll(".ave-stream-card.job").length,
    messageRows: defaultMessageRows,
    hasLatestMessage: text.includes(latestMessage),
    hasOldestSettled: settled.length > 0 && text.includes(`#${settled[0]!.seq}`),
    hasNewestSettled: settled.length > 0 && text.includes(`#${settled[settled.length - 1]!.seq}`),
    hasJobTotalText: text.includes(`任务历史（${fx.snapshot.jobs.length}）`),
    approvalCards: container.querySelectorAll(".ave-stream-card.approval").length,
    suggestionItems,
    suggestionHidden,
    insertionWorked,
    streamScroll,
    railScroll,
    railCardsAfterLoad,
    railClicks,
    railCv,
    stickyFollow,
    extentBeforeWalk,
    streamExtentAfterWalk,
    streamCvTop,
    streamCvBottom,
    oldestMessageReachable,
    messageClicks,
    hasActionableJobs: jobsTab.actionable,
    cutMarkers: preRefreshCutMarkers,
    waveformBars: preRefreshWaveformBars,
    expandedRows,
    fullJobCards: jobsTab.total,
    fullJobCardsInitial: jobsTab.initial,
    jobsTabClicks: jobsTab.clicks,
    jobsTabMs: jobsTab.ms,
    approvalsTabMs: approvalsTab.ms,
    fullApprovalCards: approvalsTab.total,

    refreshedCutMarkers: afterRefresh.cutMarkers,
    refreshedWaveformBars: afterRefresh.waveformBars,
    refreshedCutTarget: refreshedCutCount,
    refreshedBarTarget: refreshedBarCount,
    latestMessage,
  };
  root.unmount();
  return {
    mountMs,
    mountMedianMs,
    liveMountMs,
    updates,
    kinds,
    seekIndices,
    appendIndices,
    churnIndices,
    typeIndices,
    guard,
  };
}

function Studio({ rail, timeline, agent }: { rail: RailProps; timeline: TimelineProps; agent: AgentProps }) {
  // Composite stress fixture: the AI shell with the real manual timeline kept
  // visible too, so the historical cuts/waveform integrity workload is unchanged.
  return React.createElement(
    "div",
    { className: "ave-studio", "data-workspace": "ai", style: { "--rail-width": "268px", "--preview-width": "400px" } },
    React.createElement(
      "div",
      { className: "ave-body" },
      React.createElement(AppNavRail, { homeActive: true, projectsVisible: true, accountActive: false, connected: rail.connected, status: rail.status, onHome: () => {}, onToggleProjects: () => {}, onSearch: () => {}, onSettings: () => {}, onAccount: () => {} }),
      React.createElement("div", { className: "ave-rail-slot" }, React.createElement(ProjectRail, { ...rail, mode: "ai" })),
      React.createElement("div", { className: "ave-center" }, React.createElement(TimelineDeck, timeline)),
      React.createElement("div", { className: "ave-agent-slot" }, React.createElement(AgentDock, { ...agent, width: undefined })),
    ),
  );
}

declare global {
  interface Window {
    __studioBench: { run: (options: BenchOptions) => BenchResult };
  }
}

window.__studioBench = { run };
