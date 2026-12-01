/**
 * Shared, deterministic studio fixture for the AVE web studio benchmarks.
 *
 * Isomorphic (no node: builtins) so both the browser harness page and the Node
 * driver can build the identical corpus. Everything is derived from a fixed seed:
 * asset ids/names, stream descriptors, job/approval/event streams and the timeline
 * snap targets.
 */
import {
  ObjectEditWorkflowSchema,
  ProjectSnapshotSchema,
  SceneCutsSchema,
  WaveformSummarySchema,
  type AssetMetadata,
  type EditorEvent,
  type ObjectEditWorkflow,
  type ProjectSnapshot,
  type SceneCuts,
  type SourceAsset,
  type StreamDescriptor,
  type WaveformSummary,
} from "../../packages/contracts/src/v1.js";

export interface StudioFixtureOptions {
  assets: number;
  events: number;
  jobs: number;
  approvals: number;
  objectEdits: number;
  scrubSamples: number;
  cuts: number;
  waveformBuckets: number;
  markers: number;
  messages: number;
}

export const DEFAULT_FIXTURE_OPTIONS: StudioFixtureOptions = {
  assets: 600,
  events: 4000,
  jobs: 1500,
  approvals: 400,
  objectEdits: 8,
  scrubSamples: 600,
  cuts: 64,
  waveformBuckets: 1200,
  markers: 20,
  messages: 300,
};

export interface StudioFixture {
  options: StudioFixtureOptions;
  mediaDurationSec: number;
  selectedAssetId: string;
  sceneCuts: SceneCuts;
  waveform: WaveformSummary;
  markers: { id: string; sec: number; label: string }[];
  snapshot: ProjectSnapshot;
  metadata: Record<string, AssetMetadata>;
  events: EditorEvent[];
  messages: { id: string; role: "user" | "assistant" | "system"; text: string; timestamp: string }[];
  objectEdits: ObjectEditWorkflow[];
  railProjects: { projectId: string; title: string; revision: string }[];
  targets: number[];
  scrubTimes: number[];
}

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

// Deterministic 64-hex-char digest. Not a cryptographic hash; it only has to be
// stable and satisfy the contract's /^[0-9a-f]{64}$/ shape in every runtime.
function digest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c + i, 0x85ebca6b) >>> 0;
  }
  let out = "";
  for (let block = 0; block < 8; block += 1) {
    h1 = (Math.imul(h1 ^ (h1 >>> 15), 0x2545f491) ^ (h2 + block)) >>> 0;
    h2 = (Math.imul(h2 ^ (h2 >>> 13), 0x9e3779b1) + h1) >>> 0;
    out += h1.toString(16).padStart(8, "0");
  }
  return out;
}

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
    sha256: digest(`blob-${assetIndex}`),
    bytes: String(40_000_000 + assetIndex * 12_345),
    mediaType: "video/mp4",
  };
  return {
    assetId: id("asset", assetIndex),
    original: blob,
    displayName: `素材-${String(assetIndex).padStart(4, "0")}.mp4`,
    streams: [videoStream(assetIndex), audioStream(assetIndex)],
    presentationIndex: { ...blob, sha256: digest(`present-${assetIndex}`), mediaType: "application/json" },
    probe: { ...blob, sha256: digest(`probe-${assetIndex}`), mediaType: "application/json" },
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
  return {
    jobId: id("job", jobIndex),
    projectId: PROJECT_ID,
    revision: String(jobIndex),
    planHash: digest(`plan-${jobIndex}`),
    kind: (["analysis", "preview", "final", "export"] as const)[jobIndex % 4]!,
    state: states[jobIndex % states.length]!,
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
    subjectHash: digest(`subject-${i}`),
    baseTimelineRevision: String(i % 13),
    purpose: (["input", "preview", "final", "export"] as const)[i % 4]!,
    requiredInputs: [
      { type: "anchor_approval", id: id("anchor", i % 7), revision: "1", hash: digest(`anchor-${i}`) },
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

function makeObjectEdit(i: number, approvals: number, assets: number): ObjectEditWorkflow {
  return ObjectEditWorkflowSchema.parse({
    workflowId: id("wf", i),
    projectId: PROJECT_ID,
    assetId: id("asset", i % assets),
    assetContentHash: digest(`blob-${i % assets}`),
    sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
    baseTimelineRevision: "1",
    candidateManifestHash: digest(`candidates-${i}`),
    candidates: [],
    decisions: [],
    maskApprovalId: id("appr", i % approvals),
    state: i % 2 === 0 ? "awaiting_mask_review" : "awaiting_generation_review",
    workflowRevision: String(i),
    createdAt: iso(i * 1_000),
  });
}

export function buildStudioFixture(
  options: Partial<StudioFixtureOptions> = {},
): StudioFixture {
  const opts = { ...DEFAULT_FIXTURE_OPTIONS, ...options };
  const assets = Array.from({ length: opts.assets }, (_, i) => makeAsset(i));
  const metadata: Record<string, AssetMetadata> = {};
  for (const [i, asset] of assets.entries()) metadata[asset.assetId] = makeMetadata(asset, i);

  const snapshot = ProjectSnapshotSchema.parse({
    protocolVersion: "1",
    projectId: PROJECT_ID,
    title: "性能基线工程",
    revision: String(opts.assets + opts.jobs),
    baseAssetManifestHash: digest("manifest"),
    assets,
    plans: [],
    planningRuns: [{ projectId: PROJECT_ID, runId: "run-bench", kind: "planning", state: "running", createdAt: iso(0), prompt: "当前请求，无历史方案关联" }],
    approvals: Array.from({ length: opts.approvals }, (_, i) => makeApproval(i)),
    jobs: Array.from({ length: opts.jobs }, (_, i) => makeJob(i, assets[i % opts.assets]!.assetId)),
    objectEdits: Array.from({ length: opts.objectEdits }, (_, i) => ({
      workflowId: id("wfsum", i),
      assetId: id("asset", i),
      state: "awaiting_mask_review" as const,
      candidateCount: 3,
      removalCount: 1,
      workflowRevision: "1",
      createdAt: iso(0),
    })),
    latestSeq: String(opts.events),
  });

  const targets: number[] = [];
  for (let i = 0; i < opts.assets; i += 1) targets.push(i * 0.5, i * 0.5 + 0.25);

  const rand = mulberry32(0x5eed1234);
  const scrubTimes = Array.from({ length: opts.scrubSamples }, (_, i) =>
    Number(((i / opts.scrubSamples) * opts.assets * 0.5 + (rand() - 0.5) * 0.4).toFixed(3)),
  );

  const selectedAssetId = assets[0]!.assetId;
  const durationSec = 120;
  const sceneCuts = SceneCutsSchema.parse({
    assetId: selectedAssetId,
    contentHash: digest("cuts"),
    jobId: id("job", 0),
    state: "completed",
    revision: "1",
    scenecutsArtifactId: id("cutartifact", 0),
    scenecutsSha256: digest("cuts-blob"),
    threshold: "0.35",
    minGapSeconds: "1.0",
    rate: { num: "30000", den: "1001" },
    frameCount: 3600,
    truncated: false,
    cutCount: opts.cuts,
    cuts: Array.from({ length: opts.cuts }, (_, i) => ({
      frameIndex: i * Math.floor(3600 / Math.max(1, opts.cuts)),
      ptsTime: ((i * durationSec) / Math.max(1, opts.cuts)).toFixed(3),
      score: "0.900",
      aligned: { num: String(i), den: "1" },
    })),
    note: "benchmark scene cuts",
  });
  const waveform = WaveformSummarySchema.parse({
    assetId: selectedAssetId,
    contentHash: digest("wave"),
    jobId: id("job", 1),
    state: "completed",
    revision: "1",
    waveformArtifactId: id("waveartifact", 0),
    waveformSha256: digest("wave-blob"),
    streamUid: id("a", 0),
    sampleRate: 48000,
    bucketMs: 100,
    durationAnalyzedMs: String(durationSec * 1000),
    truncated: false,
    bucketCount: opts.waveformBuckets,
    buckets: Array.from({ length: opts.waveformBuckets }, (_, i) =>
      (0.15 + 0.85 * Math.abs(Math.sin(i / 17))).toFixed(3),
    ),
    note: "benchmark waveform",
  });

  return {
    options: opts,
    mediaDurationSec: durationSec,
    selectedAssetId,
    sceneCuts,
    waveform,
    markers: Array.from({ length: opts.markers }, (_, i) => ({
      id: id("marker", i),
      sec: Number(((i * durationSec) / Math.max(1, opts.markers)).toFixed(3)),
      label: `标记 ${i}`,
    })),
    snapshot,
    metadata,
    events: Array.from({ length: opts.events }, (_, i) => makeEvent(i)),
    messages: Array.from({ length: opts.messages }, (_, i) => ({
      id: id("msg", i),
      role: (["user", "assistant", "system"] as const)[i % 3]!,
      text: `第 ${i} 轮对话：请把素材 ${i % opts.assets} 的片段裁剪到 2 秒并生成预览。`,
      timestamp: iso(i * 1_000),
    })),
    objectEdits: Array.from({ length: opts.objectEdits }, (_, i) => makeObjectEdit(i, opts.approvals, opts.assets)),
    railProjects: [{ projectId: PROJECT_ID, title: "性能基线工程", revision: "1" }],
    targets,
    scrubTimes,
  };
}

export function assertFixtureShape(fx: StudioFixture): void {
  const { snapshot } = fx;
  if (snapshot.assets.length !== fx.options.assets) throw new Error("fixture asset count mismatch");
  if (snapshot.jobs.length !== fx.options.jobs) throw new Error("fixture job count mismatch");
  if (snapshot.approvals.length !== fx.options.approvals) throw new Error("fixture approval count mismatch");
  if (fx.events.length !== fx.options.events) throw new Error("fixture event count mismatch");
  if (fx.sceneCuts.cuts.length !== fx.options.cuts) throw new Error("fixture cut count mismatch");
  if (fx.waveform.buckets.length !== fx.options.waveformBuckets) {
    throw new Error("fixture waveform bucket count mismatch");
  }
}
