/**
 * Deterministic render/interaction benchmark for the AVE browser studio (@ave/web).
 *
 * It builds a large, schema-valid `ProjectSnapshot` (hundreds of assets,
 * thousands of agent events / jobs / approvals) and replays the work the studio
 * performs on every render + interaction tick using the *real* exported code
 * paths, never re-implemented copies:
 *
 *   - workbench-state: deriveProjectHealth / deriveRenderBarStatus / groupRunEvents
 *     / describeAssetMeta / formatBytes / formatTimecode
 *   - keyboard-scope: snapToTargets (timeline scrub snapping)
 *   - components/ProjectRail: full render of the asset rail (React -> markup)
 *   - components/AgentDock: full render of the agent stream (React -> markup)
 *
 * Contract: the measured run renders EVERY fixture item (asset cards and streamed
 * messages/settled-run markers are asserted present). List windowing/virtualization
 * is therefore out of scope here — the benchmark prices complete renders plus the
 * per-tick derivation and scrub pipelines, all of which must stay correct.
 *
 * Output: `METRIC <name>=<value>` lines on stdout (primary first), exit 0 on
 * success, non-zero on any fixture/render/assertion failure.
 */
import React from "react";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ObjectEditWorkflowSchema,
  ProjectSnapshotSchema,
  type AssetMetadata,
  type EditorEvent,
  type ObjectEditWorkflow,
  type ProjectSnapshot,
  type SourceAsset,
  type StreamDescriptor,
} from "../../packages/contracts/src/v1.js";
import { AgentDock, type LocalAgentMessage } from "../../apps/web/src/components/AgentDock.js";
import { ProjectRail } from "../../apps/web/src/components/ProjectRail.js";
import { snapToTargets } from "../../apps/web/src/keyboard-scope.js";
import {
  deriveProjectHealth,
  deriveRenderBarStatus,
  describeAssetMeta,
  formatBytes,
  formatTimecode,
  groupRunEvents,
} from "../../apps/web/src/workbench-state.js";

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(value);
};

// Fixed workload shape. Overridable only for local triage; the canonical run
// (no env overrides) is the benchmark.
const ASSETS = num("BENCH_ASSETS", 600);
const EVENTS = num("BENCH_EVENTS", 4000);
const JOBS = num("BENCH_JOBS", 1500);
const APPROVALS = num("BENCH_APPROVALS", 400);
const OBJECT_EDITS = num("BENCH_OBJECT_EDITS", 8);
const SCRUB_SAMPLES = num("BENCH_SCRUB_SAMPLES", 600);
const TICKS = num("BENCH_TICKS", 7); // measured ticks (median wins)
const WARMUP = num("BENCH_WARMUP", 2);

const PROJECT_ID = "proj-bench-1";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(0x5eed1234);
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const id = (prefix: string, i: number): string => `${prefix}-${String(i).padStart(6, "0")}`;
const iso = (ms: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + ms).toISOString();

function videoStream(assetIndex: number): StreamDescriptor {
  return {
    streamUid: id("v", assetIndex),
    streamIndex: 0,
    kind: "video",
    codec: "h264",
    timeBase: { num: "1", den: "90000" },
    averageRate: { num: "30000", den: "1001" },
    width: 1920,
    height: 1080,
    disposition: { default: 1, forced: 0 },
  };
}

function audioStream(assetIndex: number): StreamDescriptor {
  return {
    streamUid: id("a", assetIndex),
    streamIndex: 1,
    kind: "audio",
    codec: "aac",
    timeBase: { num: "1", den: "48000" },
    sampleRate: 48000,
    channels: 2,
    disposition: { default: 1 },
  };
}

function makeAsset(assetIndex: number): SourceAsset {
  const blob = {
    sha256: hash(`blob-${assetIndex}`),
    bytes: String(40_000_000 + assetIndex * 12_345),
    mediaType: "video/mp4",
  };
  return {
    assetId: id("asset", assetIndex),
    original: blob,
    displayName: `素材-${String(assetIndex).padStart(4, "0")}.mp4`,
    streams: [videoStream(assetIndex), audioStream(assetIndex)],
    presentationIndex: { ...blob, sha256: hash(`present-${assetIndex}`), mediaType: "application/json" },
    probe: { ...blob, sha256: hash(`probe-${assetIndex}`), mediaType: "application/json" },
    sourceNeverWritable: true,
  };
}

function makeMetadata(asset: SourceAsset, assetIndex: number): AssetMetadata {
  return {
    assetId: asset.assetId,
    contentHash: asset.original.sha256,
    durationSeconds: String(30 + (assetIndex % 90)),
    frameCount: 900 + (assetIndex % 2700),
    streams: asset.streams,
  };
}

function makeJob(jobIndex: number, assetId: string): ProjectSnapshot["jobs"][number] {
  const states = [
    "draft",
    "analyzing",
    "rendering_preview",
    "awaiting_review",
    "completed",
    "failed",
  ] as const;
  const state = states[jobIndex % states.length]!;
  return {
    jobId: id("job", jobIndex),
    projectId: PROJECT_ID,
    revision: String(jobIndex),
    planHash: hash(`plan-${jobIndex}`),
    kind: (["analysis", "preview", "final", "export"] as const)[jobIndex % 4]!,
    state,
    artifacts: [],
    analysisAssetId: assetId,
    progress: { completedUnits: String(jobIndex % 100), totalUnits: "100" },
  };
}

function makeApproval(i: number): ProjectSnapshot["approvals"][number] {
  return {
    approvalId: id("appr", i),
    projectId: PROJECT_ID,
    subjectType: (["mask_revision", "keyframe_set", "edit_plan", "candidate_revision", "export"] as const)[i % 5]!,
    subjectId: id("subject", i),
    subjectRevision: String(i % 7),
    subjectHash: hash(`subject-${i}`),
    baseTimelineRevision: String(i % 13),
    purpose: (["input", "preview", "final", "export"] as const)[i % 4]!,
    requiredInputs: [
      { type: "anchor_approval", id: id("anchor", i % 7), revision: "1", hash: hash(`anchor-${i}`) },
    ],
    diffSummary: { intent: `审批 ${i}`, operationCount: i % 12, summary: "benchmark approval" },
    generationCostCapMicros: "0",
    externalDestinations: [],
    status: (["pending", "approved", "rejected"] as const)[i % 3]!,
    expiresAt: iso(86_400_000),
  };
}

function makeEvent(i: number): EditorEvent {
  const types = ["tool.activity", "tool.result", "plan.proposed", "agent.note", "run.settled"];
  return {
    protocolVersion: "1",
    projectId: PROJECT_ID,
    sessionId: "session-bench",
    runId: "run-bench",
    eventId: id("evt", i),
    seq: String(i),
    occurredAt: iso(i * 1_000),
    type: types[i % types.length]!,
    payload: { detail: `event ${i}`, index: i },
  };
}

function makeObjectEdit(i: number): ObjectEditWorkflow {
  return ObjectEditWorkflowSchema.parse({
    workflowId: id("wf", i),
    projectId: PROJECT_ID,
    assetId: id("asset", i % ASSETS),
    assetContentHash: hash(`blob-${i % ASSETS}`),
    sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
    baseTimelineRevision: "1",
    candidateManifestHash: hash(`candidates-${i}`),
    candidates: [],
    decisions: [],
    maskApprovalId: id("appr", i % APPROVALS),
    state: i % 2 === 0 ? "awaiting_mask_review" : "awaiting_generation_review",
    workflowRevision: String(i),
    createdAt: iso(i * 1_000),
  });
}

interface Fixture {
  snapshot: ProjectSnapshot;
  metadata: Record<string, AssetMetadata>;
  events: EditorEvent[];
  messages: LocalAgentMessage[];
  objectEdits: ObjectEditWorkflow[];
  railProjects: { projectId: string; title: string; revision: string }[];
  targets: number[];
  scrubTimes: number[];
}

function buildFixture(): Fixture {
  const assets = Array.from({ length: ASSETS }, (_, i) => makeAsset(i));
  const metadata: Record<string, AssetMetadata> = {};
  for (const [i, asset] of assets.entries()) metadata[asset.assetId] = makeMetadata(asset, i);

  const snapshot = ProjectSnapshotSchema.parse({
    protocolVersion: "1",
    projectId: PROJECT_ID,
    title: "性能基线工程",
    revision: String(ASSETS + JOBS),
    baseAssetManifestHash: hash("manifest"),
    assets,
    plans: [],
    approvals: Array.from({ length: APPROVALS }, (_, i) => makeApproval(i)),
    jobs: Array.from({ length: JOBS }, (_, i) => makeJob(i, assets[i % ASSETS]!.assetId)),
    objectEdits: Array.from({ length: OBJECT_EDITS }, (_, i) => ({
      workflowId: id("wfsum", i),
      assetId: id("asset", i),
      state: "awaiting_mask_review" as const,
      candidateCount: 3,
      removalCount: 1,
      workflowRevision: "1",
      createdAt: iso(0),
    })),
    latestSeq: String(EVENTS),
  });

  const targets: number[] = [];
  for (let i = 0; i < ASSETS; i += 1) {
    targets.push(i * 0.5, i * 0.5 + 0.25);
  }
  const scrubTimes = Array.from({ length: SCRUB_SAMPLES }, (_, i) =>
    Number(((i / SCRUB_SAMPLES) * ASSETS * 0.5 + (rand() - 0.5) * 0.4).toFixed(3)),
  );

  return {
    snapshot,
    metadata,
    events: Array.from({ length: EVENTS }, (_, i) => makeEvent(i)),
    messages: Array.from({ length: 300 }, (_, i) => ({
      id: id("msg", i),
      role: (["user", "assistant", "system"] as const)[i % 3]!,
      text: `第 ${i} 轮对话：请把素材 ${i % ASSETS} 的片段裁剪到 2 秒并生成预览。`,
      timestamp: iso(i * 1_000),
    })),
    objectEdits: Array.from({ length: OBJECT_EDITS }, (_, i) => makeObjectEdit(i)),
    railProjects: [{ projectId: PROJECT_ID, title: "性能基线工程", revision: snapshot.revision }],
    targets,
    scrubTimes,
  };
}

const noop = (): void => {};

function railElement(fx: Fixture): React.ReactElement {
  return React.createElement(ProjectRail, {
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
  });
}

interface TickTimings {
  derive: number;
  queue: number;
  events: number;
  rail: number;
  agent: number;
  scrub: number;
  total: number;
}

function agentElement(fx: Fixture, queue: ProjectSnapshot["approvals"]): React.ReactElement {
  return React.createElement(AgentDock, {
    width: 380,
    focused: false,
    onFocus: noop,
    tab: "stream",
    onTabChange: noop,
    client: null,
    snapshot: fx.snapshot,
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
    messages: fx.messages,
    runId: "run-bench",
    runState: "running",
    runStartedAt: 1_700_000_000_000,
    runEvents: fx.events,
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
    onRemovePolicy: async () => {},
    onToggleCloudModels: async () => {},
  });
}

function runTick(fx: Fixture): { timings: TickTimings; markup: string; agentMarkup: string } {
  const t0 = performance.now();

  // App-level derived state (memoisable per snapshot change).
  const health = deriveProjectHealth(fx.snapshot);
  const renderBar = deriveRenderBarStatus(fx.snapshot, false);
  const tDerive = performance.now();

  // Approval queue: mirrors the filter in App.tsx (objectEdits cross-check).
  const queue = fx.snapshot.approvals.filter(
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
  const pending = queue.find((a) => a.status === "pending") ?? null;
  const tQueue = performance.now();

  // Agent stream grouping (AgentDock re-render).
  const groups = groupRunEvents(fx.events);
  const tEvents = performance.now();

  // Asset rail render (ProjectRail maps every asset + metadata lookup).
  const markup = renderToStaticMarkup(railElement(fx));
  const tRail = performance.now();

  // Agent dock render (AgentDock groups + renders the whole run event stream).
  const agentMarkup = renderToStaticMarkup(agentElement(fx, queue));
  const tAgent = performance.now();

  // Timeline scrub: snap each sampled playhead against the clip boundary index.
  let lastSnap = 0;
  let lastLabel = "";
  for (const sec of fx.scrubTimes) {
    const snapped = snapToTargets(sec, fx.targets, 0.05);
    lastSnap = snapped.snapped;
    lastLabel = formatTimecode(snapped.snapped, 30);
  }
  for (const asset of fx.snapshot.assets) {
    const info = describeAssetMeta(asset, fx.metadata[asset.assetId]);
    formatBytes(asset.original.bytes);
    lastLabel = `${info.fps.toFixed(2)}:${lastLabel}`;
  }
  const tScrub = performance.now();

  if (health !== "needs_input") throw new Error(`unexpected project health: ${health}`);
  if (renderBar !== "red") throw new Error(`unexpected render bar state: ${renderBar}`);
  if (pending === null) throw new Error("approval queue dropped its pending request");
  if (groups.length === 0) throw new Error("event grouping produced no groups");
  if (agentMarkup.length === 0) throw new Error("agent dock rendered nothing");
  if (!Number.isFinite(lastSnap) || lastLabel.length === 0) {
    throw new Error("scrub pipeline produced no output");
  }

  return {
    timings: {
      derive: tDerive - t0,
      queue: tQueue - tDerive,
      events: tEvents - tQueue,
      rail: tRail - tEvents,
      agent: tAgent - tRail,
      scrub: tScrub - tAgent,
      total: tScrub - t0,
    },
    markup,
    agentMarkup,
  };
}

// Differential oracle: the linear scan above is the reference semantics the
// optimized pipeline must keep (nearest boundary within threshold, latest wins
// ties, 3-decimal rounding). Checked once per run, not per tick.
function assertSnapSemantics(fx: Fixture): void {
  const THRESHOLD = 0.05;
  const round3 = (n: number): number => Number(n.toFixed(3));
  const probe = mulberry32(0xabcd);
  for (let i = 0; i < 2000; i += 1) {
    const sec = round3((probe() - 0.5) * ASSETS);
    const actual = snapToTargets(sec, fx.targets, THRESHOLD);
    let bestTarget: number | null = null;
    let bestDist = THRESHOLD;
    for (const t of fx.targets) {
      if (!Number.isFinite(t)) continue;
      const dist = Math.abs(sec - t);
      if (dist <= bestDist) {
        bestDist = dist;
        bestTarget = t;
      }
    }
    const expectedSnapped = bestTarget !== null ? round3(bestTarget) : round3(sec);
    if (actual.target !== bestTarget || actual.snapped !== expectedSnapped) {
      throw new Error(
        `snapToTargets(${sec}) = ${JSON.stringify(actual)} but expected ` +
          `{snapped:${expectedSnapped}, target:${JSON.stringify(bestTarget)}}`,
      );
    }
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function assertFixture(fx: Fixture, markup: string, agentMarkup: string): void {
  const assets = fx.snapshot.assets;
  if (!markup.includes(assets[0]!.displayName) || !markup.includes(assets[assets.length - 1]!.displayName)) {
    throw new Error("rail markup is missing fixture assets");
  }
  const cards = markup.split('class="ave-asset-card ').length - 1;
  if (cards !== assets.length) {
    throw new Error(`rail rendered ${cards} cards, expected exactly ${assets.length}`);
  }
  const lastMessage = fx.messages[fx.messages.length - 1]!;
  if (!agentMarkup.includes(lastMessage.text)) {
    throw new Error("agent dock is missing the latest streamed message");
  }
  const terminalSeqs = fx.events.filter((e) => e.type === "run.settled").map((e) => `#${e.seq}`);
  const oldest = terminalSeqs[0]!;
  const newest = terminalSeqs[terminalSeqs.length - 1]!;
  if (!agentMarkup.includes(oldest) || !agentMarkup.includes(newest)) {
    throw new Error("agent dock is missing the oldest or newest settled run marker");
  }
}

function main(): void {
  const fx = buildFixture();
  const ticks: TickTimings[] = [];
  let markup = "";
  let agentMarkup = "";
  for (let i = 0; i < WARMUP + TICKS; i += 1) {
    const result = runTick(fx);
    markup = result.markup;
    agentMarkup = result.agentMarkup;
    if (i >= WARMUP) ticks.push(result.timings);
  }
  assertFixture(fx, markup, agentMarkup);
  assertSnapSemantics(fx);

  const line = (name: string, value: number): void => {
    console.log(`METRIC ${name}=${Number(value.toFixed(3))}`);
  };
  line("studio_ms", median(ticks.map((t) => t.total)));
  line("studio_min_ms", Math.min(...ticks.map((t) => t.total)));
  line("rail_render_ms", median(ticks.map((t) => t.rail)));
  line("agent_render_ms", median(ticks.map((t) => t.agent)));
  line("events_ms", median(ticks.map((t) => t.events)));
  line("queue_ms", median(ticks.map((t) => t.queue)));
  line("scrub_ms", median(ticks.map((t) => t.scrub)));
  line("derive_ms", median(ticks.map((t) => t.derive)));
  line("rail_markup_bytes", Buffer.byteLength(markup, "utf8"));
  line("fixture_assets", fx.snapshot.assets.length);
  line("fixture_events", fx.events.length);
  line("fixture_jobs", fx.snapshot.jobs.length);
  line("fixture_approvals", fx.snapshot.approvals.length);
  console.log(`# workload assets=${ASSETS} events=${EVENTS} jobs=${JOBS} approvals=${APPROVALS} ticks=${TICKS}`);
}

main();
