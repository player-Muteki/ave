/**
 * The native project service.
 *
 * This is the only entry point that changes native project state. It owns the
 * ordering guarantees the plan requires: writes to one target are serialised,
 * a request is identified by its key rather than by the caller's retry, a
 * batch is checked against the revision and version it claims to be based on,
 * and content is published before anything references it.
 *
 * The native backend reports its original failure and never delegates an edit
 * to another engine, so a failure cannot be disguised as a successful edit.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256Bytes, sha256File, sha256Json } from "@ave/cas";
import { apply, parseOperations, type ApplyResult, type EditRequest, type Operation } from "@ave/ave-engine";
import { clipMappings } from "@ave/project-model";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { editorFailure, type NativeCreateFromMedia } from "@ave/contracts";
import type { Actor } from "../devices.js";
import type { Store } from "../store.js";
import { DatabaseSync } from "node:sqlite";
import { Scheduler } from "./scheduler.js";
import type { CacheStats, RenderCache } from "./cache.js";
import { probeCapabilities, type Bounds, type Capabilities } from "./pixelweave.js";
import { runJob, verifyRegions, type JobResult } from "./pixelweave-job.js";
import { writeRegionMask } from "./pixelweave-mask.js";
import {
  runPixelweaveMediaTool,
  type PixelweaveMediaTool,
} from "./pixelweave-media.js";
import { runPixelweaveObservation } from "./pixelweave-observe.js";
import { SnapshotStore } from "./snapshot-store.js";
import { WriterLease } from "./writer-lease.js";
import { CandidateStore, staleReport, type Candidate, type StaleReport } from "./candidates.js";
import { batchesOf, replay, type ReplayResult } from "./replay.js";
import {
  approvalDigest, deliver,
  type Approval, type ApprovalSubject,
} from "./deliver.js";
import { Staging } from "./staging.js";
import { verifyInterchange, writeCaptions, writeEdl, writeMarkersCsv, writeOtio } from "./interchange.js";
import { plan } from "@ave/ave-engine";
import {
  PresentationIndex, Ratio, formatExactInteger, sequenceFrames,
  type Asset, type Clip, type FrameSpan,
} from "@ave/project-model";
import { FrameIndex } from "../frame-index.js";
import { probe as probeMedia } from "../media.js";
import { presentationIndex, registerStoredMedia } from "./media-entry.js";
import {
  NativeProjectStore,
  type NativeProject,
  type NativeProjectView,
  type NativeRevision,
} from "./project-store.js";
import type { ContentAddressedStore } from "@ave/cas";
import type { AudioTailAdjustment } from "./execute.js";
import { NativeMediaUploads } from "./media-upload.js";

export interface CreateNativeProject {
  readonly name: string;
  readonly snapshot: unknown;
  readonly actor?: "owner" | "operator" | "pi";
  /** Additional rows that must commit atomically with this project. */
  readonly onCommit?: (db: DatabaseSync, projectId: string) => void;
}

export interface NativeEdit {
  readonly project: string;
  readonly branch?: string;
  readonly requestId: string;
  /** The revision the caller based this batch on. */
  readonly baseRevision: string;
  /** The monotonic version the caller last saw. */
  readonly expectedVersion: number;
  readonly label?: string;
  readonly actor?: "owner" | "operator" | "pi";
  readonly operations: unknown;
  readonly device?: string;
}

export interface NativeEditResult {
  readonly view: NativeProjectView;
  readonly apply: ApplyResult;
  /** True when this call returned an already committed result. */
  readonly replayed: boolean;
}

/** Internal Pixelweave prepare/commit orchestration. */
export interface PixelweaveCandidateEdit {
  readonly project: string;
  readonly candidate: string;
  readonly requestId: string;
  readonly expectedVersion: number;
  readonly revision: string;
  readonly sourceSha256: string;
  readonly frame: number;
  readonly bounds: Bounds;
  readonly protect: Bounds;
  readonly frames: readonly [number, number];
  readonly trackId: string;
  readonly intent: string;
  readonly changes: readonly unknown[];
  readonly precision?: string;
  readonly stage?: "prepare" | "commit";
  /** Digest returned by prepare and rechecked before an approved commit. */
  readonly approvalDigest?: string;
  /** Bounded observe view; the service disables inline images and pixel matrices. */
  readonly observe?: Readonly<Record<string, unknown>>;
  readonly actor: Actor | { readonly role: "pi"; readonly device: string };
  /** Recheck the authenticated device at approval and publication boundaries. */
  readonly authorize?: () => void;
  readonly signal: AbortSignal;
}

/** Standalone vector conversion/rendering into an isolated candidate. */
export interface PixelweaveCandidateMedia {
  readonly project: string;
  readonly candidate: string;
  readonly requestId: string;
  readonly expectedVersion: number;
  readonly revision: string;
  readonly tool: PixelweaveMediaTool;
  readonly sourceSha256: string;
  /** Render requires an independent project PNG for the output audit. */
  readonly referenceSha256?: string;
  readonly actor: Actor | { readonly role: "pi"; readonly device: string };
  /** Recheck the authenticated device at approval and publication boundaries. */
  readonly authorize?: () => void;
  readonly signal: AbortSignal;
}

/** Read-only observation of a candidate asset through a disposable import. */
export interface PixelweaveCandidateObserve {
  readonly project: string;
  readonly candidate: string;
  readonly expectedVersion: number;
  readonly revision: string;
  readonly sourceSha256: string;
  readonly observe?: Readonly<Record<string, unknown>>;
  readonly actor: Actor | { readonly role: "pi"; readonly device: string };
  /** Recheck the authenticated device at approval and publication boundaries. */
  readonly authorize?: () => void;
  readonly signal: AbortSignal;
}

/** Only the vector primitive and parameters with real service-level evidence are accepted. */
function vectorChanges(value: readonly unknown[]): readonly unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    editorFailure("INVALID_ARGUMENT", "PixelWeave 每批需要 1 至 16 项矢量修改");
  }
  const changeFields = new Set(["id", "kind", "guide"]);
  const guideFields = new Set(["svg", "opacity", "featherPx", "matchCamera"]);
  for (const item of value) {
    const change = item as Record<string, unknown> | null;
    const guide = change?.guide as Record<string, unknown> | undefined;
    const featherPx = guide?.featherPx;
    if (!change || typeof change !== "object" || Array.isArray(change) ||
        Object.keys(change).some(key => !changeFields.has(key)) ||
        change.kind !== "vector" ||
        typeof change.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(change.id) ||
        !guide || typeof guide !== "object" || Array.isArray(guide) ||
        Object.keys(guide).some(key => !guideFields.has(key)) ||
        typeof guide.svg !== "string" || guide.svg.length < 1 || guide.svg.length > 262_144 ||
        typeof guide.opacity !== "number" || !Number.isFinite(guide.opacity) ||
        guide.opacity < 0 || guide.opacity > 1 ||
        (featherPx !== undefined && (typeof featherPx !== "number" || !Number.isFinite(featherPx) ||
          featherPx < 0 || featherPx > 32)) ||
        (guide.matchCamera !== undefined && typeof guide.matchCamera !== "boolean")) {
      editorFailure("CAPABILITY_UNAVAILABLE", "该 PixelWeave 图元或参数尚未通过 AVE 集成验收");
    }
  }
  return value;
}

const PIXELWEAVE_VOLATILE_FIELDS = new Set([
  // Fresh imports receive a random project identity. Timings and span
  // statistics describe execution, not the edit being approved. Paths and
  // inline image bytes are not model-facing approval semantics either.
  "revisionHash", "revisionSha256", "bindingDigest", "recordSha256", "projectId",
  "elapsedMs", "geometryStats", "data", "path", "dir", "directory", "fullOutputPath",
]);

function pixelweaveSemantics(value: unknown, depth = 0): unknown {
  if (depth > 24) editorFailure("RESOURCE_EXHAUSTED", "PixelWeave 报告嵌套过深");
  if (Array.isArray(value)) return value.map(item => pixelweaveSemantics(item, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (PIXELWEAVE_VOLATILE_FIELDS.has(key)) continue;
      result[key] = pixelweaveSemantics((value as Record<string, unknown>)[key], depth + 1);
    }
    return result;
  }
  return value;
}

function pixelweaveApprovalDigest(options: PixelweaveCandidateEdit, prepared: unknown): string {
  return sha256Json({
    schema: "ave/pixelweave-approval/1",
    project: options.project,
    candidate: options.candidate,
    requestId: options.requestId,
    expectedVersion: options.expectedVersion,
    revision: options.revision,
    sourceSha256: options.sourceSha256,
    frame: options.frame,
    bounds: options.bounds,
    protect: options.protect,
    frames: options.frames,
    trackId: options.trackId,
    intent: options.intent,
    changes: options.changes,
    precision: options.precision ?? null,
    prepared: pixelweaveSemantics(prepared),
  });
}

function pixelweaveObserveView(value: Readonly<Record<string, unknown>> | undefined) {
  if (value === undefined) return undefined;
  const allowed = new Set(["crop", "zoom", "sampleMetrics", "includePixels", "returnInlineImage"]);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.has(key)) ||
      (value.includePixels !== undefined && value.includePixels !== false) ||
      (value.returnInlineImage !== undefined && value.returnInlineImage !== false) ||
      (value.sampleMetrics !== undefined && typeof value.sampleMetrics !== "boolean") ||
      (value.zoom !== undefined && (typeof value.zoom !== "number" || !Number.isFinite(value.zoom) ||
        value.zoom < 1 || value.zoom > 4))) {
    editorFailure("INVALID_ARGUMENT", "PixelWeave observe 参数超出只读白名单");
  }
  if (value.crop !== undefined && (!Array.isArray(value.crop) || value.crop.length !== 4 ||
      !value.crop.every(item => Number.isSafeInteger(item)) ||
      (value.crop[0] as number) < 0 || (value.crop[1] as number) < 0 ||
      (value.crop[2] as number) <= 0 || (value.crop[3] as number) <= 0)) {
    editorFailure("INVALID_ARGUMENT", "PixelWeave observe 裁剪区域无效");
  }
  return {
    ...(value.crop ? { crop: value.crop } : {}),
    ...(value.zoom !== undefined ? { zoom: value.zoom } : {}),
    sampleMetrics: value.sampleMetrics ?? true,
    includePixels: false,
    returnInlineImage: false,
  };
}

const PIXELWEAVE_PUBLIC_DROP = new Set([
  "data", "path", "dir", "directory", "fulloutputpath", "output", "outputpath",
  "input", "inputpath", "sourcepath", "executable", "program", "command", "args",
  "cwd", "root", "projectdir", "workspace", "image", "inlineimage", "pixels",
  "pixelvalues", "base64", "content", "svg", "svgz", "credential", "credentials",
  "token", "secret", "authorization", "projectid", "revisionhash",
  "revisionsha256", "bindingdigest", "recordsha256", "elapsedms", "geometrystats",
]);

function pixelweaveHostPath(value: string): boolean {
  return value.includes("://") || value.includes("file://") ||
    /(^|[\s"'=(])\/(?:[^/\s]+\/)+/.test(value) ||
    /(^|[\s"'=(])(?:[A-Za-z]:[\\/]|\\\\)/.test(value);
}

/** Bounded, model/RPC-safe evidence. Host paths and inline payloads never leave. */
function pixelweavePublic<T>(value: T): T {
  let nodes = 0;
  const visit = (current: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > 4096 || depth > 24) {
      editorFailure("RESOURCE_EXHAUSTED", "PixelWeave 报告超出公开证据上限");
    }
    if (typeof current === "string") {
      return current.length <= 4096 && !pixelweaveHostPath(current) ? current : undefined;
    }
    if (typeof current === "bigint") return current.toString();
    if (typeof current === "number" && !Number.isFinite(current)) return undefined;
    if (Array.isArray(current)) {
      if (current.length > 512) editorFailure("RESOURCE_EXHAUSTED", "PixelWeave 报告数组过长");
      const result: unknown[] = [];
      for (const item of current) {
        const safe = visit(item, depth + 1);
        if (safe !== undefined) result.push(safe);
      }
      return result;
    }
    if (current && typeof current === "object") {
      const entries = Object.entries(current);
      if (entries.length > 512) editorFailure("RESOURCE_EXHAUSTED", "PixelWeave 报告字段过多");
      const result: Record<string, unknown> = {};
      for (const [key, item] of entries) {
        const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (PIXELWEAVE_PUBLIC_DROP.has(normalized)) continue;
        const safe = visit(item, depth + 1);
        if (safe !== undefined) result[key] = safe;
      }
      return result;
    }
    return current;
  };
  return (visit(value, 0) ?? {}) as T;
}

function pixelweaveReason(value: unknown, fallback: string): string {
  const safe = pixelweavePublic(value);
  return typeof safe === "string" && safe.length <= 512 ? safe : fallback;
}

function nextGraphicOrder(snapshot: Snapshot): number {
  let next = 0;
  for (const track of snapshot.sequence.tracks) {
    if (track.kind !== "graphic") continue;
    for (const layer of track.layers) {
      if (Number.isSafeInteger(layer.order) && layer.order >= next) next = layer.order + 1;
    }
  }
  if (!Number.isSafeInteger(next)) editorFailure("RESOURCE_EXHAUSTED", "图层顺序已耗尽");
  return next;
}

function unchanged(snapshot: Snapshot): ApplyResult {
  return { snapshot, diff: [], affected: [], anchorMap: [], created: [] };
}

interface ExportDelivery {
  readonly blob: { sha256: string; bytes: string; mediaType: string };
  readonly qa: { decodedFrames: number; video: boolean; audio: boolean; duration: number };
  readonly audioAdjustments: readonly AudioTailAdjustment[];
}

interface PreviewRecord extends ExportDelivery {
  readonly project: string;
  /** Undefined only for trusted in-process callers, never for native RPC. */
  readonly device: string | undefined;
  readonly revision: string;
  readonly planDigest: string;
  readonly bytes: Uint8Array;
  readonly expiresAt: number;
}

const PREVIEW_TTL = 5 * 60_000;
const PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
const PREVIEW_MAX_FRAMES = 300;
const PREVIEW_MAX_RECORDS = 8;

interface PendingExport {
  readonly id: string;
  readonly project: string;
  readonly branch: string;
  readonly version: number;
  readonly revision: string;
  readonly contentHash: string;
  readonly frames: [number, number];
  readonly format: "h264" | "hevc" | "prores" | "png" | "lossless" | "wav" | "flac";
  readonly quality: number | null;
  readonly burnCaptions: boolean;
  readonly width: number;
  readonly height: number;
  readonly requester: Actor | null;
  readonly requestId: string | null;
  readonly expiresAt: number;
  /** The actual compiled plan, not a hash of this row or its random id. */
  readonly planDigest: string;
  /** Set only after the delivery and its independent QA have completed. */
  readonly delivery?: ExportDelivery;
}

function exportSubject(pending: PendingExport): ApprovalSubject {
  return {
    projectId: pending.project,
    revision: pending.revision,
    planDigest: pending.planDigest,
    frames: pending.frames,
    profile: "master",
    encoding: pending.format,
    actor: pending.requester ? `${pending.requester.role}:${pending.requester.device}` : null,
    requestId: pending.requestId,
  };
}

export interface NativeServiceOptions {
  readonly scheduler?: Scheduler;
  readonly cache?: RenderCache;
  readonly pixelweaveExecutable?: string;
  readonly journal?: Pick<Store, "transaction" | "record">;
}

export class NativeProjectService {
  private readonly snapshots: SnapshotStore;
  private readonly projects: NativeProjectStore;
  private readonly candidates: CandidateStore;
  private readonly scheduler: Scheduler;
  private readonly cache?: RenderCache;
  private readonly pixelweaveExecutable?: string;
  private readonly journal?: Pick<Store, "transaction" | "record">;
  private readonly cas: ContentAddressedStore;
  private readonly staging: Staging;
  private readonly frameIndex: FrameIndex;
  /** Native media transfer state; completed bytes live only in the CAS. */
  readonly media: NativeMediaUploads;
  /** Claims held by this process; a claimed row without one is crash recovery. */
  private readonly activeExports = new Set<string>();
  /** Bounded, expiring, non-public preview bytes; never an approved delivery. */
  private readonly previews = new Map<string, PreviewRecord>();
  private readonly previewSignals = new WeakMap<AbortSignal, string>();
  private previewDeadline?: NodeJS.Timeout;
  /**
   * @param stagingRoot where disposable render directories go. It is explicit
   *   because a default would put temporaries wherever the process happened to
   *   start, which is never where they belong.
   */
  constructor(
    private readonly db: DatabaseSync,
    cas: ContentAddressedStore,
    stagingRoot: string,
    options: NativeServiceOptions = {},
  ) {
    this.cas = cas;
    this.scheduler = options.scheduler ?? new Scheduler();
    this.cache = options.cache;
    this.pixelweaveExecutable = options.pixelweaveExecutable;
    this.journal = options.journal;
    this.snapshots = new SnapshotStore(cas);
    this.projects = new NativeProjectStore(db, options.journal);
    this.candidates = new CandidateStore(db, options.journal);
    this.staging = new Staging(stagingRoot, db);
    this.frameIndex = new FrameIndex(db);
    this.media = new NativeMediaUploads(db, cas, this.scheduler);
    db.exec(`CREATE TABLE IF NOT EXISTS native_pending_exports (
      digest TEXT PRIMARY KEY, expires INTEGER NOT NULL, doc TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS native_export_requests (
      scope TEXT PRIMARY KEY, digest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS native_create_requests (
      device TEXT NOT NULL, request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES native_projects(id),
      PRIMARY KEY (device, request_id)
    ) STRICT`);
    const exportColumns = db.prepare("PRAGMA table_info(native_pending_exports)").all() as { name: string }[];
    if (!exportColumns.some(column => column.name === "state")) {
      db.exec("ALTER TABLE native_pending_exports ADD COLUMN state TEXT NOT NULL DEFAULT 'pending'");
    }
  }

  /** Counters for the production cache, when this service has one wired in. */
  get renderCacheStatistics(): CacheStats | undefined {
    return this.cache?.statistics;
  }

  /** Probe read-only PixelWeave capabilities using daemon-owned binary configuration. */
  async pixelweaveCapabilities(): Promise<{ available: boolean; capabilities?: Capabilities; reason?: string }> {
    if (!this.pixelweaveExecutable) {
      return { available: false, reason: "PixelWeave 未配置可执行路径" };
    }
    try {
      const capabilities = await probeCapabilities({ executable: this.pixelweaveExecutable });
      return {
        available: capabilities.available,
        capabilities: pixelweavePublic(capabilities),
        ...(!capabilities.available ? {
          reason: pixelweaveReason(capabilities.reason, "PixelWeave 不可用"),
        } : {}),
      };
    } catch (error) {
      return {
        available: false,
        reason: pixelweaveReason(error instanceof Error ? error.message : String(error), "PixelWeave 探测失败"),
      };
    }
  }

  /** Resolve and verify the daemon-owned private runtime, never a caller path. */
  private async requirePixelweaveRuntime() {
    if (!this.pixelweaveExecutable) {
      editorFailure("CAPABILITY_UNAVAILABLE", "PixelWeave 未配置可执行路径");
    }
    const executable = this.pixelweaveExecutable;
    const resources = join(dirname(dirname(executable)), "share", "pixelweave");
    const capabilities = await probeCapabilities({ executable });
    if (!capabilities.available || capabilities.maxDimension === undefined) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        pixelweaveReason(capabilities.reason, "PixelWeave 不可用或尺寸上限未知"),
      );
    }
    const provenance = await readFile(join(resources, "source.json"), "utf8")
      .then(text => JSON.parse(text) as {
        packageVersion?: string;
        upstream?: { version?: string };
      })
      .catch(() => null);
    if (!provenance || provenance.packageVersion !== capabilities.packageVersion ||
        provenance.upstream?.version !== capabilities.version) {
      editorFailure("CAPABILITY_UNAVAILABLE", "PixelWeave 二进制与私有来源清单不匹配");
    }
    return { executable, resources, capabilities, maxDimension: capabilities.maxDimension };
  }

  /**
   * Prepare an approval digest, or recompute and place an approved result.
   * Pi may prepare only its assigned candidate; only owner can commit.
   */
  async pixelweaveEditCandidate(options: PixelweaveCandidateEdit) {
    const prepare = options.stage === "prepare";
    if (prepare ? options.actor.role !== "owner" && options.actor.role !== "pi" : options.actor.role !== "owner") {
      editorFailure("PERMISSION_DENIED", prepare
        ? "只有 owner 或被分配的 Pi 可以准备 PixelWeave 候选"
        : "只有 owner 可以核准 PixelWeave 提交");
    }
    options.authorize?.();
    if (options.approvalDigest !== undefined && !/^[a-f0-9]{64}$/.test(options.approvalDigest)) {
      editorFailure("INVALID_ARGUMENT", "PixelWeave 批准摘要无效");
    }
    if (!this.pixelweaveExecutable) {
      editorFailure("CAPABILITY_UNAVAILABLE", "PixelWeave 未配置可执行路径");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(options.requestId) ||
        !/^[a-f0-9]{64}$/.test(options.sourceSha256) ||
        !Number.isInteger(options.expectedVersion) || options.expectedVersion < 1 ||
        !Number.isInteger(options.frame) || options.frame < 0 ||
        options.intent.trim().length < 1 || options.intent.length > 512 ||
        options.trackId.length < 1 || options.trackId.length > 128 ||
        !Array.isArray(options.frames) || options.frames.length !== 2 ||
        !options.frames.every(value => Number.isSafeInteger(value) && value >= 0) ||
        options.frames[1] <= options.frames[0]) {
      editorFailure("INVALID_ARGUMENT", "PixelWeave 作业参数无效");
    }
    const changes = vectorChanges(options.changes);
    const observe = pixelweaveObserveView(options.observe);
    options.signal.throwIfAborted();
    const candidate = this.candidates.get(options.project, options.candidate);
    if (candidate.status !== "open" || candidate.version !== options.expectedVersion ||
        candidate.head !== options.revision) {
      editorFailure("REVISION_CONFLICT", "PixelWeave 作业的候选版本已过期");
    }
    const snapshot = await this.candidateSnapshot(options.project, options.candidate);
    const sourceAsset = snapshot.assets.find(asset => asset.sha256 === options.sourceSha256);
    if (!sourceAsset) editorFailure("ASSET_NOT_FOUND", "工程没有引用这份 PixelWeave 源图");
    if (options.frame !== 0) {
      editorFailure("CAPABILITY_UNAVAILABLE", "目前只实测 PNG 首帧，视频抽帧尚未开放");
    }

    const { executable, resources, capabilities, maxDimension } = await this.requirePixelweaveRuntime();
    const source = this.cas.pathFor({ sha256: options.sourceSha256 });
    const info = await lstat(source, { bigint: true }).catch(() => null);
    if (!info?.isFile()) editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 源图已丢失");
    const sourceBlob = {
      sha256: options.sourceSha256,
      bytes: info.size.toString(),
      mediaType: "image/png",
    };
    if (!await this.cas.verifyBlob(sourceBlob)) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 源图校验失败");
    }
    const media = await probeMedia(source, options.signal);
    const size: [number, number] = [media.width, media.height];
    if (!media.format.includes("png") || !media.video || size[0] < 1 || size[1] < 1) {
      editorFailure("CAPABILITY_UNAVAILABLE", "目前只实测 PNG 源图");
    }
    if (size[0] > maxDimension || size[1] > maxDimension) {
      editorFailure("CAPABILITY_UNAVAILABLE", `源图超过已实测的 ${maxDimension} 像素边长上限`);
    }
    if (observe?.crop) {
      const [x, y, width, height] = observe.crop as [number, number, number, number];
      if (x + width > size[0] || y + height > size[1]) {
        editorFailure("INVALID_ARGUMENT", "PixelWeave observe 裁剪区域超出源图");
      }
    }

    const maskDirectory = await this.staging.create("inspect");
    let job: JobResult | undefined;
    try {
      // Pixelweave uses the suffix to select an importer. Give it a verified,
      // read-only .png copy rather than exposing the suffix-less CAS path or
      // allowing a worker to modify the original object.
      const stagedSource = join(maskDirectory, "source.png");
      await copyFile(source, stagedSource, constants.COPYFILE_EXCL);
      await chmod(stagedSource, 0o444);
      if (await sha256File(stagedSource) !== options.sourceSha256) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 暂存源图校验失败");
      }
      const mask = join(maskDirectory, "mask.png");
      const protect = join(maskDirectory, "protect.png");
      await writeRegionMask(mask, size, options.bounds);
      await writeRegionMask(protect, size, options.protect, { allowEmpty: true });
      job = await runJob({
        executable,
        resources,
        staging: this.staging,
        capabilities,
        signal: options.signal,
        request: {
          sourceSha256: options.sourceSha256,
          revision: options.revision,
          frame: options.frame,
          bounds: options.bounds,
          intent: options.intent,
          ...(options.precision ? { precision: options.precision } : {}),
        },
        expectedRevision: options.revision,
        source: stagedSource,
        mask,
        protect,
        changes,
        requestId: options.requestId,
        decisionRef: `ave-${randomUUID()}`,
        stage: prepare ? "prepare" : "commit",
        ...(observe ? { observe } : {}),
        verify: !prepare,
        audit: !prepare,
        beforeCommit: async prepared => {
          options.authorize?.();
          if (options.approvalDigest !== undefined &&
              pixelweaveApprovalDigest(options, prepared) !== options.approvalDigest) {
            editorFailure("REVISION_CONFLICT", "PixelWeave 准备摘要已过期，禁止提交");
          }
        },
        authorized: !prepare,
      });
      options.authorize?.();
      if (await sha256File(stagedSource) !== options.sourceSha256) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 作业修改了暂存源图");
      }
      await this.staging.release(maskDirectory);
      if (!await this.cas.verifyBlob(sourceBlob)) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 作业改变了只读源图");
      }
      const prepared = job.prepared;
      if (!prepared) editorFailure("WORKER_FAILED", "PixelWeave 没有返回准备报告");
      if (prepare) {
        const approvalDigest = pixelweaveApprovalDigest(options, prepared);
        const previewPath = join(job.directory, "preview", "compare-roi.png");
        const previewInfo = await lstat(previewPath).catch(() => null);
        const preview = previewInfo?.isFile() ? await this.cas.importFile(previewPath, "image/png") : undefined;
        await this.staging.release(job.directory);
        return {
          stage: "prepare" as const,
          approvalDigest,
          ...(preview ? { preview } : {}),
          prepared: pixelweavePublic(prepared),
          draft: pixelweavePublic({
            status: job.draft.status,
            candidates: job.draft.candidates,
            previews: job.draft.previews,
          }),
          ...(job.observe !== undefined ? { observe: pixelweavePublic(job.observe) } : {}),
          isolated: job.isolation.isolated,
        };
      }
      // Compare the delivered pixels with the CAS original itself, not with
      // an 'original' file the worker could have rewritten alongside its output.
      const regions = await verifyRegions({ ...job, original: source }, options.bounds, options.protect);
      if (!regions.passed) {
        editorFailure("QA_FAILED", "PixelWeave 成品越过授权区或保护区");
      }
      if (!job.edited) editorFailure("QA_FAILED", "PixelWeave 没有产出可登记的 PNG");
      const blob = await this.cas.importFile(job.edited, "image/png");
      const key = sha256Bytes(Buffer.from(options.requestId, "utf8")).slice(0, 24);
      const rawTimeBase = sourceAsset.videoTimeBase ??
        [snapshot.sequence.fps[1], snapshot.sequence.fps[0]];
      const timeBase: [number, number] = [Number(rawTimeBase[0]), Number(rawTimeBase[1])];
      if (!timeBase.every(value => Number.isSafeInteger(value) && value > 0)) {
        editorFailure("INVALID_ARGUMENT", "PixelWeave 源图的时基超出安全整数范围");
      }
      options.authorize?.();
      const placed = await this.editCandidate({
        project: options.project,
        candidate: options.candidate,
        requestId: `pw-place-${key}`,
        expectedVersion: options.expectedVersion,
        label: "PixelWeave 精修",
        signal: options.signal,
        operations: [{
          op: "asset.bind",
          assetId: `pw-${key}`,
          sha256: blob.sha256,
          videoTimeBase: timeBase,
          geometry: { codedSize: size, rotation: 0, pixelAspect: [1, 1] },
        }, {
          op: "layer.place",
          layerId: `pw-layer-${key}`,
          trackId: options.trackId,
          frames: [options.frames[0], options.frames[1]],
          assetId: `pw-${key}`,
          order: nextGraphicOrder(snapshot),
          sourceRevision: options.revision,
          sourceFrame: options.frame,
          sourceBounds: [0, 0, size[0], size[1]],
        }],
      });
      return {
        stage: "commit" as const,
        approvalDigest: pixelweaveApprovalDigest(options, prepared),
        candidate: placed.candidate,
        asset: blob,
        regions,
        isolated: job.isolation.isolated,
        draft: pixelweavePublic({
          status: job.draft.status,
          candidates: job.draft.candidates,
          previews: job.draft.previews,
        }),
        ...(job.observe !== undefined ? { observe: pixelweavePublic(job.observe) } : {}),
        ...(job.verify !== undefined ? { verify: pixelweavePublic(job.verify) } : {}),
        ...(job.audit !== undefined ? { audit: pixelweavePublic(job.audit) } : {}),
        ...(job.commit ? { commit: { status: job.commit.status, epoch: job.epoch } } : {}),
      };
    } catch (error) {
      await this.staging.release(maskDirectory).catch(() => {});
      if (job) await this.staging.release(job.directory).catch(() => {});
      throw error;
    }
  }

  /** Observe through MCP without changing a candidate or retaining a ledger. */
  async pixelweaveObserveCandidate(options: PixelweaveCandidateObserve) {
    options.authorize?.();
    if (!/^[a-f0-9]{64}$/.test(options.sourceSha256) ||
        !Number.isInteger(options.expectedVersion) || options.expectedVersion < 1) {
      editorFailure("INVALID_ARGUMENT", "PixelWeave observe 参数无效");
    }
    const observe = pixelweaveObserveView(options.observe) ?? {
      sampleMetrics: true, includePixels: false, returnInlineImage: false,
    };
    options.signal.throwIfAborted();
    const candidate = this.candidates.get(options.project, options.candidate);
    if (candidate.version !== options.expectedVersion || candidate.head !== options.revision) {
      editorFailure("REVISION_CONFLICT", "PixelWeave observe 的候选版本已过期");
    }
    const snapshot = await this.candidateSnapshot(options.project, options.candidate);
    if (!snapshot.assets.some(asset => asset.sha256 === options.sourceSha256)) {
      editorFailure("ASSET_NOT_FOUND", "候选工程没有引用这份 PixelWeave 源图");
    }
    const { executable, resources, maxDimension } = await this.requirePixelweaveRuntime();
    const source = this.cas.pathFor({ sha256: options.sourceSha256 });
    const info = await lstat(source, { bigint: true }).catch(() => null);
    if (!info?.isFile() || !await this.cas.verifyBlob({
      sha256: options.sourceSha256, bytes: info.size.toString(), mediaType: "image/png",
    })) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 源图校验失败");
    }
    const media = await probeMedia(source, options.signal);
    const size: [number, number] = [media.width, media.height];
    if (!media.format.includes("png") || !media.video || size[0] < 1 || size[1] < 1) {
      editorFailure("CAPABILITY_UNAVAILABLE", "observe 目前只实测 PNG 源图");
    }
    if (size[0] > maxDimension || size[1] > maxDimension) {
      editorFailure("CAPABILITY_UNAVAILABLE", `源图超过已实测的 ${maxDimension} 像素边长上限`);
    }
    if (observe.crop) {
      const [x, y, width, height] = observe.crop as [number, number, number, number];
      if (x + width > size[0] || y + height > size[1]) {
        editorFailure("INVALID_ARGUMENT", "PixelWeave observe 裁剪区域超出源图");
      }
    }
    const observed = await runPixelweaveObservation({
      executable,
      resources,
      staging: this.staging,
      source,
      sourceSha256: options.sourceSha256,
      view: observe,
      signal: options.signal,
    });
    options.authorize?.();
    return {
      candidate,
      observe: pixelweavePublic(observed.report),
      isolated: observed.isolation.isolated,
    };
  }

  /**
   * Run a standalone convert/render job. The output is audited before entering
   * the CAS, then bound only to this candidate; no timeline layer is placed.
   */
  async pixelweaveMediaTool(options: PixelweaveCandidateMedia) {
    if (options.actor.role !== "owner" && options.actor.role !== "pi") {
      editorFailure("PERMISSION_DENIED", "只有 owner 或被分配的 Pi 可以运行 PixelWeave 媒体工具");
    }
    options.authorize?.();
    if (!this.pixelweaveExecutable) {
      editorFailure("CAPABILITY_UNAVAILABLE", "PixelWeave 未配置可执行路径");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(options.requestId) ||
        !/^[a-f0-9]{64}$/.test(options.sourceSha256) ||
        (options.referenceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(options.referenceSha256)) ||
        !Number.isInteger(options.expectedVersion) || options.expectedVersion < 1 ||
        (options.tool !== "convert" && options.tool !== "render") ||
        (options.tool === "render" && options.referenceSha256 === undefined)) {
      editorFailure("INVALID_ARGUMENT", "PixelWeave 媒体工具参数无效");
    }
    options.signal.throwIfAborted();
    const candidate = this.candidates.get(options.project, options.candidate);
    if (candidate.status !== "open" || candidate.version !== options.expectedVersion ||
        candidate.head !== options.revision) {
      editorFailure("REVISION_CONFLICT", "PixelWeave 媒体工具的候选版本已过期");
    }
    const snapshot = await this.candidateSnapshot(options.project, options.candidate);
    const sourceAsset = snapshot.assets.find(asset => asset.sha256 === options.sourceSha256);
    if (!sourceAsset) editorFailure("ASSET_NOT_FOUND", "候选工程没有引用这份 PixelWeave 输入");
    if (options.referenceSha256 !== undefined &&
        !snapshot.assets.some(asset => asset.sha256 === options.referenceSha256)) {
      editorFailure("ASSET_NOT_FOUND", "候选工程没有引用这份独立参考图");
    }
    for (const sha256 of new Set([options.sourceSha256, options.referenceSha256])) {
      if (!sha256) continue;
      const file = this.cas.pathFor({ sha256 });
      const info = await lstat(file, { bigint: true }).catch(() => null);
      if (!info?.isFile() || !await this.cas.verifyBlob({
        sha256, bytes: info.size.toString(), mediaType: "application/octet-stream",
      })) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 输入不在完整的工程 CAS 中");
      }
    }

    const { executable, resources, maxDimension } = await this.requirePixelweaveRuntime();
    const result = await runPixelweaveMediaTool({
      tool: options.tool,
      executable,
      resources,
      staging: this.staging,
      cas: this.cas,
      source: this.cas.pathFor({ sha256: options.sourceSha256 }),
      sourceSha256: options.sourceSha256,
      ...(options.referenceSha256 ? {
        reference: this.cas.pathFor({ sha256: options.referenceSha256 }),
        referenceSha256: options.referenceSha256,
      } : {}),
      maxDimension,
      requestId: options.requestId,
      signal: options.signal,
    });
    const key = sha256Bytes(Buffer.from(options.requestId, "utf8")).slice(0, 24);
    const assetId = `pw-${options.tool}-${key}`;
    const rawTimeBase = sourceAsset.videoTimeBase ??
      [snapshot.sequence.fps[1], snapshot.sequence.fps[0]];
    const timeBase: [number, number] = [Number(rawTimeBase[0]), Number(rawTimeBase[1])];
    if (!timeBase.every(value => Number.isSafeInteger(value) && value > 0)) {
      editorFailure("INVALID_ARGUMENT", "PixelWeave 源素材的时基超出安全整数范围");
    }
    options.authorize?.();
    const placed = await this.editCandidate({
      project: options.project,
      candidate: options.candidate,
      requestId: `pw-media-place-${key}`,
      expectedVersion: options.expectedVersion,
      label: options.tool === "convert" ? "PixelWeave 矢量转换" : "PixelWeave 独立渲染",
      signal: options.signal,
      operations: [{
        op: "asset.bind",
        assetId,
        sha256: result.blob.sha256,
        videoTimeBase: timeBase,
        ...(result.size ? {
          geometry: { codedSize: result.size, rotation: 0, pixelAspect: [1, 1] },
        } : {}),
      }],
    });
    return {
      tool: options.tool,
      candidate: placed.candidate,
      asset: result.blob,
      report: pixelweavePublic(result.report),
      ...(result.audit !== undefined ? { audit: pixelweavePublic(result.audit) } : {}),
      ...(result.size ? { size: result.size } : {}),
      isolated: result.isolated,
    };
  }

  /** Create a candidate from the working version, without touching it. */
  async createCandidate(
    projectId: string,
    expectedVersion: number,
    name: string,
  ): Promise<{ candidate: Candidate; view: NativeProjectView }> {
    return this.scheduler.write(projectId, async () => {
      const project = this.projects.project(projectId, expectedVersion);
      const branch = this.projects.activeBranch(project);
      const base = this.projects.revision(projectId, branch.head);
      const now = Date.now();
      const candidate: Candidate = {
        id: randomUUID(),
        project: projectId,
        branch: branch.id,
        name,
        baseRevision: base.id,
        head: base.id,
        parent: null,
        version: 1,
        status: "open",
        createdAt: now,
        updatedAt: now,
        adoptedAs: null,
      };
      this.candidates.create(candidate);
      return { candidate, view: this.projects.view(project) };
    });
  }

  listCandidates(projectId: string): Candidate[] {
    return this.candidates.list(projectId);
  }

  getCandidate(projectId: string, candidateId: string): Candidate {
    return this.candidates.get(projectId, candidateId);
  }

  /** The snapshot a candidate's head shows. */
  async candidateSnapshot(projectId: string, candidateId: string): Promise<Snapshot> {
    const candidate = this.candidates.get(projectId, candidateId);
    const own = this.candidates.revision(candidate.id, candidate.head);
    const blob = own?.blob ?? this.projects.revision(projectId, candidate.head).blob;
    return this.snapshots.read(blob);
  }

  /** A new ID may reference only content the daemon has already verified. */
  private async verifyAssetBindings(operations: readonly Operation[]): Promise<void> {
    for (const operation of operations) {
      if (operation.op !== "asset.bind") continue;
      const file = this.cas.pathFor({ sha256: operation.sha256 });
      const info = await lstat(file, { bigint: true }).catch(() => null);
      if (!info?.isFile() || !await this.cas.verifyBlob({
        sha256: operation.sha256,
        bytes: info.size.toString(),
        mediaType: "application/octet-stream",
      })) {
        editorFailure("ASSET_NOT_FOUND", `素材 ${operation.assetId} 的内容 ${operation.sha256} 未登记或校验失败`);
      }
    }
  }

  /**
   * Edit a candidate.
   *
   * The candidate keeps its own version counter, so one candidate's progress
   * never invalidates another. The working version is not read or written.
   */
  async editCandidate(input: {
    project: string;
    candidate: string;
    requestId: string;
    expectedVersion: number;
    label?: string;
    operations: unknown;
    signal?: AbortSignal;
  }): Promise<{ candidate: Candidate; apply: ApplyResult; replayed: boolean }> {
    return this.scheduler.write(`${input.project}:candidate:${input.candidate}`, async () => {
      const candidate = this.candidates.get(input.project, input.candidate);
      if (candidate.status !== "open") {
        editorFailure("WORKFLOW_STATE", `候选已是 ${candidate.status} 状态，不能再修改`);
      }
      // The key identifies the request by its operations only. A retry arrives
      // with a newer expected version, because the first attempt moved the
      // candidate, so including the version would make every retry look like
      // a different request and defeat the whole point.
      const requestHash = sha256Json({
        operations: input.operations,
        ...(input.label ? { label: input.label } : {}),
      });
      // A repeated request id returns what it already produced. A model repeats
      // a call when a reply is lost, and applying it twice would advance the
      // candidate for a request the user only made once.
      const previous = this.candidates.idempotency(input.requestId, candidate.id);
      if (previous) {
        if (previous.requestHash !== requestHash) {
          editorFailure("IDEMPOTENCY_CONFLICT", "同一请求编号不能用于不同的操作内容");
        }
        const committed = this.candidates.revision(candidate.id, previous.revision)
          ?? this.projects.revision(input.project, previous.revision);
        return {
          candidate: this.candidates.get(input.project, input.candidate),
          apply: previous.noChange
            ? unchanged(await this.snapshots.read(committed.blob))
            : await this.replay(committed),
          replayed: true,
        };
      }
      input.signal?.throwIfAborted();
      if (candidate.version !== input.expectedVersion) {
        editorFailure("REVISION_CONFLICT", "候选已更新，请先同步最新版本");
      }
      const baseRevision = this.candidates.revision(candidate.id, candidate.head)
        ?? this.projects.revision(input.project, candidate.head);
      const before = await this.snapshots.read(baseRevision.blob);
      const operations = parseOperations(input.operations);
      await this.verifyAssetBindings(operations);
      const result = apply(before, {
        requestId: input.requestId,
        baseRevision: candidate.head,
        expectedVersion: input.expectedVersion,
        ...(input.label ? { label: input.label } : {}),
        operations,
      });
      if (this.snapshots.hashOf(result.snapshot) === baseRevision.contentHash) {
        input.signal?.throwIfAborted();
        const current = this.candidates.get(input.project, input.candidate);
        if (current.status !== "open" || current.version !== candidate.version) {
          editorFailure("REVISION_CONFLICT", "候选已更新，请先同步最新版本");
        }
        this.candidates.recordIdempotency(input.requestId, candidate.id, requestHash, baseRevision.id, true);
        return { candidate, apply: unchanged(before), replayed: false };
      }
      const stored = await this.snapshots.publish(result.snapshot);
    this.notePublished(stored.hash);
      const now = Date.now();
      const revision: NativeRevision = {
        id: randomUUID(),
        project: input.project,
        branch: candidate.branch,
        parent: candidate.head,
        contentHash: stored.hash,
        blob: stored.blob,
        label: input.label ?? "候选剪辑",
        createdAt: now,
        actor: "pi",
        requestId: input.requestId,
        baseRevision: candidate.head,
        result: {
          diff: result.diff.map(entry => ({ ...entry })),
          affected: result.affected.map(range => ({
            start: range.start.toString(), end: range.end.toString(), reason: range.reason,
          })),
          anchorMap: result.anchorMap.map(anchor => ({
            id: anchor.id,
            kind: anchor.kind,
            ...(anchor.before ? { before: { frames: [...anchor.before.frames], ...(anchor.before.sourcePts ? { sourcePts: [...anchor.before.sourcePts] } : {}) } } : {}),
            ...(anchor.after ? { after: { frames: [...anchor.after.frames], ...(anchor.after.sourcePts ? { sourcePts: [...anchor.after.sourcePts] } : {}) } } : {}),
          })),
          created: [...result.created],
        },
      };
      const next = this.candidates.append(
        candidate, revision, input.expectedVersion, input.operations as unknown[],
        { requestId: input.requestId, requestHash },
      );
      return { candidate: next, apply: result, replayed: false };
    });
  }

  /**
   * How a candidate compares with the working version now.
   *
   * A stale candidate is reported, never merged. The report names what each
   * side changed and which objects both touched.
   */
  async candidateStatus(projectId: string, candidateId: string): Promise<StaleReport> {
    const candidate = this.candidates.get(projectId, candidateId);
    const project = this.projects.project(projectId);
    const working = this.projects.activeBranch(project).head;
    return staleReport(candidate, working, async revisionId => {
      const own = this.candidates.revision(candidate.id, revisionId);
      const blob = own?.blob ?? this.projects.revision(projectId, revisionId).blob;
      const snapshot = await this.snapshots.read(blob);
      // Every positioned object counts, not only clips: a caption both sides
      // moved is a conflict a stale report must name, or a real collision
      // would pass unnoticed.
      const objects: { id: string; frames: readonly [number, number] }[] = [];
      for (const mapping of clipMappings(snapshot)) {
        objects.push({
          id: mapping.clip.id,
          frames: [Number(mapping.output.start), Number(mapping.output.end)] as const,
        });
      }
      for (const track of snapshot.sequence.tracks) {
        if (track.kind === "caption") {
          for (const cue of track.cues) {
            objects.push({ id: cue.id, frames: [Number(cue.frames[0]), Number(cue.frames[1])] as const });
          }
        } else if (track.kind === "graphic") {
          for (const layer of track.layers) {
            objects.push({ id: layer.id, frames: [Number(layer.frames[0]), Number(layer.frames[1])] as const });
          }
        }
      }
      return objects;
    });
  }

  /**
   * Adopt a candidate.
   *
   * Adoption produces one new revision whose parent is the working version at
   * this moment, so the whole adoption is a single undoable step. A candidate
   * that has gone stale cannot be adopted: the user is told what changed on
   * both sides and decides whether to replay or discard it.
   */
  async adoptCandidate(
    projectId: string,
    candidateId: string,
    expectedVersion: number,
    requestId: string,
  ): Promise<{ view: NativeProjectView; candidate: Candidate }> {
    return this.scheduler.write(projectId, async () => {
      const candidate = this.candidates.get(projectId, candidateId);
      const target = `${projectId}:adopt:${candidateId}`;
      // The expected working version may advance between a lost response and
      // its retry. The candidate identity and content may not change.
      const requestHash = sha256Json({ head: candidate.head, baseRevision: candidate.baseRevision });
      const previous = this.projects.idempotency(requestId, target);
      if (previous) {
        const own = this.candidates.revision(candidate.id, candidate.head)
          ?? this.projects.revision(projectId, candidate.head);
        const sameContentRetry = candidate.adoptedAs === previous.revision && previous.requestHash === own.contentHash;
        if (previous.requestHash !== requestHash && !sameContentRetry) {
          editorFailure("IDEMPOTENCY_CONFLICT", "同一采纳请求编号不能用于不同的候选内容");
        }
        if (candidate.adoptedAs === previous.revision) {
          return { view: this.projects.view(this.projects.project(projectId)), candidate };
        }
        editorFailure("WORKFLOW_STATE", "采纳记录与候选状态不一致");
      }
      if (candidate.status !== "open") {
        editorFailure("WORKFLOW_STATE", `候选已是 ${candidate.status} 状态`);
      }
      const project = this.projects.project(projectId, expectedVersion);
      const branch = this.projects.activeBranch(project);
      const status = await this.candidateStatus(projectId, candidateId);
      if (status.stale) {
        editorFailure(
          "REVISION_CONFLICT",
          `候选基于 ${status.baseRevision}，工作版本已是 ${status.workingRevision}；` +
            `工作版本改动了 ${status.workingChanges.length} 个对象，候选改动了 ${status.candidateChanges.length} 个，` +
            `其中 ${status.conflicts.length} 个双方都改过。不做无提示合并，请重新计算后再采纳`,
        );
      }
      const own = this.candidates.revision(candidate.id, candidate.head);
      const snapshot = await this.snapshots.read(
        own?.blob ?? this.projects.revision(projectId, candidate.head).blob,
      );
      const stored = await this.snapshots.publish(snapshot);
    this.notePublished(stored.hash);
      const now = Date.now();
      const revision: NativeRevision = {
        id: randomUUID(),
        project: projectId,
        branch: branch.id,
        // The parent is the working version now, so undoing an adoption
        // returns to exactly what the user had.
        parent: branch.head,
        contentHash: stored.hash,
        blob: stored.blob,
        label: `采纳候选：${candidate.name}`,
        createdAt: now,
        actor: "owner",
        requestId,
        baseRevision: branch.head,
        result: null,
      };
      const next = this.projects.commitRevision(projectId, expectedVersion, { ...branch, head: revision.id }, revision, {
        requestId,
        target,
        requestHash,
        revision: revision.id,
        createdAt: now,
      }, () => this.candidates.markAdopted(candidate, revision.id));
      const adopted = this.candidates.get(projectId, candidateId);
      return { view: this.projects.view(next), candidate: adopted };
    });
  }

  /**
   * Replay a candidate onto the working version as it is now.
   *
   * The candidate's operations are evaluated again against the current base,
   * so a candidate that no longer applies is either remapped or reported. The
   * result becomes a new candidate whose base is the working version, and the
   * original candidate is left exactly as it was.
   */
  async replayCandidate(
    projectId: string,
    candidateId: string,
    expectedVersion: number,
    name: string,
  ): Promise<{ candidate: Candidate; replay: ReplayResult }> {
    return this.scheduler.write(projectId, async () => {
      const source = this.candidates.get(projectId, candidateId);
      const project = this.projects.project(projectId, expectedVersion);
      const branch = this.projects.activeBranch(project);
      const base = await this.snapshots.read(this.projects.revision(projectId, branch.head).blob);
      const chain = this.candidates.revisionChain(source);
      const batches = batchesOf(chain, revision => this.candidates.operationsOf(source.id, revision));
      const result = replay({
        base,
        batches,
        requestPrefix: `replay:${source.id}`,
        expectedVersion: 1,
      });
      if (!result.complete || !result.snapshot) {
        // A replay that stopped leaves no candidate behind: the user decides
        // what to do with the operations that could not be mapped.
        return { candidate: source, replay: result };
      }
      // The new candidate is created here rather than through createCandidate,
      // which would take the same write lock this call already holds and wait
      // for itself.
      const now = Date.now();
      const replayedCandidate: Candidate = {
        id: randomUUID(),
        project: projectId,
        branch: branch.id,
        name,
        baseRevision: branch.head,
        head: branch.head,
        parent: null,
        version: 1,
        status: "open",
        createdAt: now,
        updatedAt: now,
        adoptedAs: null,
      };
      this.candidates.create(replayedCandidate);
      const stored = await this.snapshots.publish(result.snapshot);
    this.notePublished(stored.hash);
      const revision: NativeRevision = {
        id: randomUUID(),
        project: projectId,
        branch: branch.id,
        parent: branch.head,
        contentHash: stored.hash,
        blob: stored.blob,
        label: `重放候选：${source.name}`,
        createdAt: now,
        actor: "pi",
        requestId: `replay:${source.id}`,
        baseRevision: branch.head,
        result: null,
      };
      const next = this.candidates.append(
        replayedCandidate, revision, replayedCandidate.version,
        batches.flatMap(batch => batch.operations),
      );
      return { candidate: next, replay: result };
    });
  }

  /**
   * Ask for an export.
   *
   * This produces something to approve, not a file. An export is bound to the
   * revision, the range, the plan and the format together, so a change to any
   * of them makes an approval that was granted for the earlier request
   * unusable. Requesting an export never renders anything.
   */
  private presentExport(pending: PendingExport, digest: string) {
    return {
      digest,
      summary: [
        "导出 " + pending.format,
        "修订 " + pending.revision.slice(0, 8),
        "内容 " + pending.contentHash.slice(0, 12),
        pending.width + "×" + pending.height,
        ...(pending.quality === null ? [] : ["质量 " + pending.quality]),
        pending.burnCaptions ? "烧录字幕" : "不烧录字幕",
        "帧 " + pending.frames[0] + "–" + (pending.frames[1] - 1),
      ].join(" · "),
      planDigest: pending.planDigest,
      revision: pending.revision,
      frames: pending.frames,
      expiresAt: pending.expiresAt,
    };
  }

  /** Notify already-connected review clients without putting a digest or path in the event. */
  private recordExport(pending: PendingExport) {
    this.journal?.record({
      kind: "project", project: pending.project, ref: pending.revision, branch: pending.branch,
    });
  }

  /** Keep an export state transition and its event in one database transaction. */
  private writeExport<T>(write: () => T): T {
    if (this.journal) return this.journal.transaction(write);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Compile the exact plan an approver will see and the executor will run. */
  private async compileExport(pending: PendingExport) {
    const revision = this.projects.revision(pending.project, pending.revision);
    if (revision.contentHash !== pending.contentHash) {
      editorFailure("REVISION_CONFLICT", "工程内容已更新，请重新申请审批");
    }
    const snapshot = await this.snapshots.read(revision.blob);
    const { sources, geometry, indexes, assetRates } = await this.resolveSources(snapshot);
    const renderPlan = plan(snapshot, {
      range: { start: BigInt(pending.frames[0]), end: BigInt(pending.frames[1]) },
      profile: pending.format === "png"
        ? {
            kind: "frame", frame: pending.frames[0],
            width: pending.width, height: pending.height,
          }
        : {
            kind: "master",
            width: pending.width,
            height: pending.height,
            fps: [Number(snapshot.sequence.fps[0]), Number(snapshot.sequence.fps[1])],
          },
      encoding: pending.format === "png"
        ? { kind: "png", depth: 8 }
        : pending.format === "lossless"
          ? { kind: "lossless", audio: "none" }
          : pending.format === "hevc"
            ? { kind: "hevc", quality: pending.quality ?? 80, audio: "aac" }
            : pending.format === "prores"
              ? { kind: "prores", profile: "standard", audio: "pcm" }
              : pending.format === "wav"
                ? { kind: "wav", rate: Number(snapshot.sequence.audioRate) }
                : pending.format === "flac"
                  ? { kind: "flac", rate: Number(snapshot.sequence.audioRate) }
                  : { kind: "h264", quality: pending.quality ?? 80, audio: "aac" },
      indexes,
      burnCaptions: pending.burnCaptions,
    });
    if ((pending.format === "wav" || pending.format === "flac") && !renderPlan.audio.length) {
      editorFailure("INVALID_ARGUMENT", "工程没有可导出的音轨");
    }
    const mediaType = pending.format === "png"
      ? "image/png"
      : pending.format === "lossless"
        ? "video/x-matroska"
        : pending.format === "prores"
          ? "video/quicktime"
          : pending.format === "wav"
            ? "audio/wav"
            : pending.format === "flac"
              ? "audio/flac"
              : "video/mp4";
    const resources = [...new Set([...snapshot.assets, ...snapshot.fonts].map(asset => asset.sha256))].sort();
    const cacheInput = { plan: renderPlan, resources, specification: pending.contentHash };
    return { revision, snapshot, sources, geometry, indexes, assetRates, renderPlan, mediaType, cacheInput };
  }

  async requestExport(input: {
    project: string;
    revision: string;
    range?: readonly [number, number];
    format: "h264" | "hevc" | "prores" | "png" | "lossless" | "wav" | "flac";
    quality?: number;
    burnCaptions?: boolean;
    requester?: Actor;
    requestId?: string;
  }): Promise<{ digest: string; summary: string; planDigest: string; revision: string; frames: [number, number]; expiresAt: number }> {
    const project = this.projects.project(input.project);
    const branch = this.projects.activeBranch(project);
    if (branch.head !== input.revision) {
      editorFailure("REVISION_CONFLICT", "导出必须针对当前修订，请先同步最新版本");
    }
    const revision = this.projects.revision(input.project, input.revision);
    const snapshot = await this.snapshots.read(revision.blob);
    const total = sequenceFrames(snapshot);
    const frames: [number, number] = input.range
      ? [Number(input.range[0]), Number(input.range[1])]
      : [0, Number(total)];
    if (!frames.every(Number.isSafeInteger) || frames[0] < 0 || frames[1] > Number(total) || frames[1] <= frames[0]) {
      editorFailure("INVALID_ARGUMENT", "导出范围超出成片");
    }
    if (input.format === "png" && frames[1] - frames[0] !== 1) {
      editorFailure("INVALID_ARGUMENT", "PNG 导出必须恰好选择一帧");
    }
    const requested: PendingExport = {
      id: randomUUID(), project: project.id, branch: branch.id, version: project.version,
      revision: revision.id, contentHash: revision.contentHash, frames,
      format: input.format,
      quality: input.format === "h264" || input.format === "hevc" ? input.quality ?? 80 : null,
      burnCaptions: input.format === "wav" || input.format === "flac" ? false : input.burnCaptions ?? true,
      width: Number(snapshot.sequence.size[0]), height: Number(snapshot.sequence.size[1]),
      requester: input.requester ?? null, requestId: input.requestId ?? null,
      expiresAt: Date.now() + 30 * 60_000, planDigest: "",
    };
    const compiled = await this.compileExport(requested);
    const pending: PendingExport = { ...requested, planDigest: compiled.renderPlan.digest };
    const digest = approvalDigest(exportSubject(pending));
    const scope = pending.requestId === null ? null : JSON.stringify([
      exportSubject(pending).actor, pending.project, pending.requestId,
    ]);
    if (scope !== null) {
      const mapping = this.db.prepare("SELECT digest FROM native_export_requests WHERE scope = ?")
        .get(scope) as { digest: string } | undefined;
      if (mapping) {
        if (mapping.digest !== digest) {
          editorFailure("IDEMPOTENCY_CONFLICT", "导出请求 ID 已用于不同的参数");
        }
        const row = this.db.prepare("SELECT doc FROM native_pending_exports WHERE digest = ?")
          .get(mapping.digest) as { doc: string } | undefined;
        if (!row) editorFailure("WORKFLOW_STATE", "导出请求的持久记录不完整");
        return this.presentExport(JSON.parse(row.doc) as PendingExport, mapping.digest);
      }
    }
    const existing = this.db.prepare("SELECT doc FROM native_pending_exports WHERE digest = ?")
      .get(digest) as { doc: string } | undefined;
    if (existing) {
      // Repair a key mapping if an older interrupted write left only the row.
      if (scope !== null) {
        this.db.prepare("INSERT OR IGNORE INTO native_export_requests (scope, digest) VALUES (?,?)")
          .run(scope, digest);
      }
      // Without a caller key, an expired/final request is never silently
      // renewed under the same approval digest. A new requestId starts fresh.
      return this.presentExport(JSON.parse(existing.doc) as PendingExport, digest);
    }
    this.writeExport(() => {
      this.db.prepare(
        "INSERT INTO native_pending_exports (digest, expires, doc, state) VALUES (?,?,?,'pending')",
      ).run(digest, pending.expiresAt, JSON.stringify(pending));
      if (scope !== null) {
        this.db.prepare("INSERT INTO native_export_requests (scope, digest) VALUES (?,?)").run(scope, digest);
      }
      this.recordExport(pending);
    });
    return this.presentExport(pending, digest);
  }

  /** List persistent export state without exposing another operator's requests. */
  async listExports(input: { project: string; offset?: number; actor: Actor }) {
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) editorFailure("INVALID_ARGUMENT", "导出列表偏移无效");
    const rows = this.db.prepare(
      `SELECT digest, doc, state FROM native_pending_exports
       WHERE json_extract(doc, '$.project') = ?
       ORDER BY expires DESC, digest LIMIT 50 OFFSET ?`,
    ).all(input.project, offset) as { digest: string; doc: string; state: string }[];
    const now = Date.now();
    return rows.flatMap(row => {
      const pending = JSON.parse(row.doc) as PendingExport;
      if (input.actor.role !== "owner" &&
          (pending.requester?.device !== input.actor.device || pending.requester.role !== input.actor.role)) {
        return [];
      }
      const state = row.state === "pending" && now >= pending.expiresAt
        ? "expired"
        : row.state === "claimed" && !this.activeExports.has(row.digest)
          ? "pending"
          : row.state;
      return [{
        ...this.presentExport(pending, row.digest),
        state: state as "pending" | "claimed" | "approved" | "refused" | "expired",
        ...(pending.delivery ? { result: pending.delivery } : {}),
      }];
    });
  }

  /** Approve or refuse a persistent export request exactly once. */
  async approveExport(input: {
    project: string;
    digest: string;
    allow: boolean;
    signal?: AbortSignal;
    authorize?: (requester: Actor | null) => void;
  }): Promise<ExportDelivery | null> {
    const row = this.db.prepare("SELECT doc, state FROM native_pending_exports WHERE digest = ?")
      .get(input.digest) as { doc: string; state: string } | undefined;
    if (!row) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    const pending = JSON.parse(row.doc) as PendingExport;
    if (!/^[a-f0-9]{64}$/.test(pending.planDigest) ||
        (pending.requestId !== null && typeof pending.requestId !== "string")) {
      editorFailure("WORKFLOW_STATE", "待批记录来自旧版本，请重新申请导出审批");
    }
    const subject = exportSubject(pending);
    if (pending.project !== input.project || approvalDigest(subject) !== input.digest) {
      editorFailure("INVALID_ARGUMENT", "审批与实际任务不一致");
    }
    const checkCurrent = () => {
      if (input.signal?.aborted) editorFailure("CANCELLED", "导出已取消");
      if (Date.now() >= pending.expiresAt) editorFailure("APPROVAL_EXPIRED", "审批已过期");
      input.authorize?.(pending.requester);
      const project = this.projects.project(pending.project);
      const branch = this.projects.activeBranch(project);
      if (branch.id !== pending.branch || branch.head !== pending.revision || project.version !== pending.version) {
        editorFailure("REVISION_CONFLICT", "工程版本已更新，请重新申请审批");
      }
    };
    checkCurrent();
    let state = row.state;
    if (state === "claimed" && !this.activeExports.has(input.digest)) {
      // The single-writer lease means no other process can own this claim.
      this.db.prepare("UPDATE native_pending_exports SET state='pending' WHERE digest=? AND state='claimed'")
        .run(input.digest);
      state = "pending";
    }
    if (state === "approved" && pending.delivery) {
      if (!await this.cas.verifyBlob(pending.delivery.blob)) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "已交付产物已丢失或校验失败");
      }
      return pending.delivery;
    }
    if (state !== "pending") editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    const claimed = this.db.prepare(
      "UPDATE native_pending_exports SET state='claimed' WHERE digest=? AND state='pending'",
    ).run(input.digest);
    if (claimed.changes !== 1) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    this.activeExports.add(input.digest);
    if (!input.allow) {
      try {
        this.writeExport(() => {
          const refused = this.db.prepare(
            "UPDATE native_pending_exports SET state='refused' WHERE digest=? AND state='claimed'",
          ).run(input.digest);
          if (refused.changes !== 1) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
          this.recordExport(pending);
        });
      } finally {
        this.activeExports.delete(input.digest);
      }
      return null;
    }
    try {
      const compiled = await this.compileExport(pending);
      if (compiled.renderPlan.digest !== pending.planDigest) {
        editorFailure("REVISION_CONFLICT", "最终渲染计划与审批摘要不一致");
      }
      const approval: Approval = {
        subject, digest: input.digest, granted: true, expiresAt: pending.expiresAt,
      };
      const finish = (result: ExportDelivery): ExportDelivery => {
        checkCurrent();
        const completed: PendingExport = { ...pending, delivery: result };
        this.writeExport(() => {
          const updated = this.db.prepare(
            "UPDATE native_pending_exports SET doc=?, state='approved' WHERE digest=? AND state='claimed'",
          ).run(JSON.stringify(completed), input.digest);
          if (updated.changes !== 1) editorFailure("APPROVAL_CONSUMED", "审批在发布前已失效");
          this.recordExport(completed);
        });
        return result;
      };
      const cached = await this.cache?.lookup(compiled.cacheInput);
      if (cached?.qa) {
        checkCurrent();
        return finish({ blob: cached.blob, qa: cached.qa, audioAdjustments: cached.audioAdjustments });
      }
      const result = await this.scheduler.render(input.digest, async signal => {
        checkCurrent();
        const delivered = await deliver({
          plan: compiled.renderPlan,
          projectId: pending.project,
          revision: pending.revision,
          approval,
          subject,
          cas: this.cas,
          staging: this.staging,
          sources: compiled.sources,
          geometry: compiled.geometry,
          assetRates: compiled.assetRates,
          fontHashes: new Map(compiled.snapshot.fonts.map(font => [font.id, font.sha256])),
          sampleRate: Number(compiled.snapshot.sequence.audioRate),
          signal,
        });
        try {
          // Publish through CAS's streaming importer. A feature-length master
          // must never be duplicated into a whole-file Buffer in the daemon.
          const blob = await this.cas.importFile(delivered.file, compiled.mediaType);
          checkCurrent();
          if (blob.bytes !== String(delivered.bytes)) {
            editorFailure("ARTIFACT_HASH_MISMATCH", "导出文件在独立复查后发生变化");
          }
          const { decodedFrames, video, audio, duration } = delivered.qa;
          const qa = { decodedFrames, video, audio, duration };
          checkCurrent();
          await this.cache?.store(compiled.cacheInput, blob, qa, delivered.audioAdjustments);
          return { blob, qa, audioAdjustments: delivered.audioAdjustments };
        } finally {
          await this.staging.release(delivered.directory);
        }
      }, { key: input.digest, priority: "background", signal: input.signal });
      checkCurrent();
      return finish(result);
    } catch (error) {
      // A retryable render/QA failure was never approved for publication.
      this.db.prepare("UPDATE native_pending_exports SET state='pending' WHERE digest=? AND state='claimed'")
        .run(input.digest);
      throw error;
    } finally {
      this.activeExports.delete(input.digest);
    }
  }

  /** Share work only within one device and connection, never across auth closures. */
  private previewScope(device: string | undefined, signal: AbortSignal | undefined): string {
    const owner = device ?? "internal";
    if (!signal) return owner;
    let id = this.previewSignals.get(signal);
    if (!id) {
      id = randomUUID();
      this.previewSignals.set(signal, id);
    }
    return `${owner}:${id}`;
  }

  private armPreviewDeadline(): void {
    clearTimeout(this.previewDeadline);
    this.previewDeadline = undefined;
    let next: number | undefined;
    for (const record of this.previews.values()) {
      if (next === undefined || record.expiresAt < next) next = record.expiresAt;
    }
    if (next === undefined) return;
    const delay = Math.min(2_147_483_647, Math.max(1, next - Date.now()));
    this.previewDeadline = setTimeout(() => this.clearExpiredPreviews(), delay).unref();
  }

  private clearExpiredPreviews(): void {
    const now = Date.now();
    for (const [id, record] of this.previews) {
      if (record.expiresAt <= now) this.previews.delete(id);
    }
    this.armPreviewDeadline();
  }

  /**
   * Render a bounded, read-only preview without creating an export approval.
   * The bytes live only in this process and expire; they are not a delivery.
   */
  async preview(input: {
    project: string;
    device?: string;
    revision: string;
    range?: readonly [number, number];
    format: "h264" | "png";
    quality?: number;
    burnCaptions?: boolean;
    scale?: number;
    signal?: AbortSignal;
    authorize?: () => void;
  }) {
    const checkCurrent = () => {
      if (input.signal?.aborted) editorFailure("CANCELLED", "预览已取消");
      input.authorize?.();
    };
    checkCurrent();
    const project = this.projects.project(input.project);
    const revision = this.projects.revision(input.project, input.revision);
    const snapshot = await this.snapshots.read(revision.blob);
    const total = sequenceFrames(snapshot);
    if (input.format === "png" && !input.range) {
      editorFailure("INVALID_ARGUMENT", "PNG 预览必须指定恰好一帧");
    }
    const frames: [number, number] = input.range
      ? [Number(input.range[0]), Number(input.range[1])]
      : [0, Number(total)];
    if (!frames.every(Number.isSafeInteger) || frames[0] < 0 || frames[1] > Number(total) || frames[1] <= frames[0]) {
      editorFailure("INVALID_ARGUMENT", "预览范围超出成片");
    }
    if (input.format === "png" && frames[1] - frames[0] !== 1) {
      editorFailure("INVALID_ARGUMENT", "PNG 预览必须恰好选择一帧");
    }
    if (input.format === "h264" && frames[1] - frames[0] > PREVIEW_MAX_FRAMES) {
      editorFailure("INVALID_ARGUMENT", `预览一次最多 ${PREVIEW_MAX_FRAMES} 帧，请缩小范围`);
    }
    const scale = input.scale ?? (input.format === "h264"
      ? Math.min(1, 960 / Number(snapshot.sequence.size[0]), 540 / Number(snapshot.sequence.size[1]))
      : 1);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 1) {
      editorFailure("INVALID_ARGUMENT", "预览缩放必须位于 (0,1]");
    }
    const width = Math.max(2, Math.floor(Number(snapshot.sequence.size[0]) * scale / 2) * 2);
    const height = Math.max(2, Math.floor(Number(snapshot.sequence.size[1]) * scale / 2) * 2);
    if (width < 16 || height < 16 || width > 16384 || height > 16384) {
      editorFailure("INVALID_ARGUMENT", "预览缩放后的尺寸超出允许范围");
    }
    const pending: PendingExport = {
      id: randomUUID(), project: project.id, branch: revision.branch, version: project.version,
      revision: revision.id, contentHash: revision.contentHash, frames,
      format: input.format,
      quality: input.format === "h264" ? input.quality ?? 70 : null,
      burnCaptions: input.burnCaptions ?? true,
      width, height, requester: null, requestId: null,
      expiresAt: Date.now() + PREVIEW_TTL, planDigest: "",
    };
    const compiled = await this.compileExport(pending);
    checkCurrent();
    const key = `preview:${this.previewScope(input.device, input.signal)}:${compiled.renderPlan.digest}`;
    const rendered = await this.scheduler.render(key, async signal => {
      checkCurrent();
      const delivered = await deliver({
        plan: compiled.renderPlan,
        projectId: project.id,
        revision: revision.id,
        preview: true,
        cas: this.cas,
        staging: this.staging,
        sources: compiled.sources,
        geometry: compiled.geometry,
        assetRates: compiled.assetRates,
        fontHashes: new Map(compiled.snapshot.fonts.map(font => [font.id, font.sha256])),
        sampleRate: Number(compiled.snapshot.sequence.audioRate),
        signal,
      });
      try {
        // Check the daemon-owned output before allocating its Buffer. The
        // post-read size comparison also catches a replacement during read.
        const info = await lstat(delivered.file);
        if (!info.isFile() || info.size > PREVIEW_MAX_BYTES || delivered.bytes > PREVIEW_MAX_BYTES) {
          editorFailure("RESOURCE_EXHAUSTED", "预览超过 16 MiB，请缩小范围或降低预览缩放");
        }
        const bytes = await readFile(delivered.file);
        checkCurrent();
        if (bytes.length !== info.size || bytes.length !== delivered.bytes) {
          editorFailure("ARTIFACT_HASH_MISMATCH", "预览文件在读取期间发生变化");
        }
        return {
          bytes,
          qa: delivered.qa,
          audioAdjustments: delivered.audioAdjustments,
          planDigest: delivered.planDigest,
        };
      } finally {
        await this.staging.release(delivered.directory);
      }
    }, { key, priority: "interactive", signal: input.signal });
    checkCurrent();

    const now = Date.now();
    this.clearExpiredPreviews();
    while (this.previews.size >= PREVIEW_MAX_RECORDS) {
      const oldest = this.previews.keys().next().value;
      if (oldest === undefined) break;
      this.previews.delete(oldest);
    }
    const id = randomUUID();
    const blob = {
      sha256: sha256Bytes(rendered.bytes),
      bytes: rendered.bytes.length.toString(),
      mediaType: compiled.mediaType,
    };
    const qa = {
      decodedFrames: rendered.qa.decodedFrames,
      video: rendered.qa.video,
      audio: rendered.qa.audio,
      duration: rendered.qa.duration,
    };
    const record: PreviewRecord = {
      project: project.id,
      device: input.device,
      revision: revision.id,
      planDigest: rendered.planDigest,
      blob,
      qa,
      audioAdjustments: rendered.audioAdjustments,
      bytes: rendered.bytes,
      expiresAt: now + PREVIEW_TTL,
    };
    this.previews.set(id, record);
    this.armPreviewDeadline();
    return {
      id,
      project: project.id,
      revision: revision.id,
      planDigest: record.planDigest,
      blob,
      qa,
      ...(record.audioAdjustments.length ? { audioAdjustments: record.audioAdjustments } : {}),
      expiresAt: record.expiresAt,
    };
  }

  /** Read a bounded chunk of an unexpired, non-public preview. */
  async readPreviewChunk(input: {
    id: string;
    project: string;
    device?: string;
    offset: number;
    length: number;
    authorize?: () => void;
  }): Promise<{
    metadata: {
      id: string;
      project: string;
      revision: string;
      offset: number;
      length: number;
      sha256: string;
      blob: { sha256: string; bytes: string; mediaType: string };
    };
    body: Uint8Array;
  }> {
    input.authorize?.();
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 ||
        !Number.isSafeInteger(input.length) || input.length <= 0 || input.length > 256 * 1024) {
      editorFailure("INVALID_ARGUMENT", "预览下载范围无效");
    }
    this.clearExpiredPreviews();
    const record = this.previews.get(input.id);
    if (!record) editorFailure("NOT_FOUND", "预览不存在或已过期，请重新渲染");
    if (record.project !== input.project || record.device !== input.device) {
      editorFailure("PERMISSION_DENIED", "当前设备不能读取这个预览");
    }
    if (input.offset >= record.bytes.length) {
      editorFailure("RANGE_NOT_SATISFIABLE", "预览下载超出产物范围");
    }
    const body = record.bytes.slice(input.offset, Math.min(input.offset + input.length, record.bytes.length));
    input.authorize?.();
    return {
      metadata: {
        id: input.id,
        project: record.project,
        revision: record.revision,
        offset: input.offset,
        length: body.length,
        sha256: sha256Bytes(body),
        blob: record.blob,
      },
      body,
    };
  }

  /** Read one bounded chunk of an approved delivery after reauthorizing it. */
  async readExportChunk(input: {
    project: string;
    digest: string;
    offset: number;
    length: number;
    actor: Actor;
    authorize?: (requester: Actor | null) => void;
  }): Promise<{
    metadata: {
      project: string;
      digest: string;
      revision: string;
      offset: number;
      length: number;
      sha256: string;
      blob: { sha256: string; bytes: string; mediaType: string };
    };
    body: Uint8Array;
  }> {
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 ||
        !Number.isSafeInteger(input.length) || input.length <= 0 || input.length > 256 * 1024) {
      editorFailure("INVALID_ARGUMENT", "下载范围无效");
    }
    const row = this.db.prepare("SELECT doc, state FROM native_pending_exports WHERE digest = ?")
      .get(input.digest) as { doc: string; state: string } | undefined;
    if (!row) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    const pending = JSON.parse(row.doc) as PendingExport;
    if (pending.project !== input.project || approvalDigest(exportSubject(pending)) !== input.digest) {
      editorFailure("PERMISSION_DENIED", "当前设备不能读取这个导出产物");
    }
    const checkCurrent = () => {
      if (Date.now() >= pending.expiresAt) editorFailure("APPROVAL_EXPIRED", "审批已过期");
      input.authorize?.(pending.requester);
      // An operator may retrieve only the delivery it requested. A workstation
      // owner may retrieve any approved delivery for the project.
      if (input.actor.role !== "owner" &&
          (pending.requester?.device !== input.actor.device || pending.requester.role !== input.actor.role)) {
        editorFailure("PERMISSION_DENIED", "当前设备不能读取这个导出产物");
      }
      const revision = this.projects.revision(pending.project, pending.revision);
      if (revision.contentHash !== pending.contentHash) {
        editorFailure("REVISION_CONFLICT", "导出产物与工程修订不一致");
      }
    };
    checkCurrent();
    if (row.state !== "approved" || !pending.delivery) {
      editorFailure("WORKFLOW_STATE", "需要一份经审批并通过独立复查的成片");
    }
    let body: Uint8Array;
    try {
      body = await this.cas.readChunk(
        pending.delivery.blob, BigInt(input.offset), BigInt(input.length),
      );
    } catch (error) {
      // Do not leak a host path from a missing CAS object. Other errors,
      // including range and integrity failures, keep their specific meaning.
      if ((error as { code?: unknown }).code === "ENOENT") {
        editorFailure("ARTIFACT_HASH_MISMATCH", "导出产物已丢失或校验失败");
      }
      throw error;
    }
    // Revocation or expiry while the disk read was in flight still wins over
    // the reply; no verified bytes are returned after either happens.
    checkCurrent();
    return {
      metadata: {
        project: pending.project,
        digest: input.digest,
        revision: pending.revision,
        offset: input.offset,
        length: body.length,
        sha256: sha256Bytes(body),
        blob: pending.delivery.blob,
      },
      body,
    };
  }

  /**
   * Resolve every asset a snapshot references to a file and a presentation
   * index, so a plan can select frames.
   */
  private async resolveSources(snapshot: Snapshot): Promise<{
    sources: Map<string, string>;
    geometry: Map<string, { width: number; height: number }>;
    indexes: Map<string, PresentationIndex>;
    assetRates: Map<string, number>;
  }> {
    const sources = new Map<string, string>();
    const geometry = new Map<string, { width: number; height: number }>();
    const indexes = new Map<string, PresentationIndex>();
    const assetRates = new Map<string, number>();
    for (const asset of snapshot.assets) {
      const file = this.cas.pathFor({ sha256: asset.sha256 });
      const info = await lstat(file, { bigint: true }).catch(() => null);
      if (!info?.isFile() || !await this.cas.verifyBlob({
        sha256: asset.sha256, bytes: info.size.toString(), mediaType: "application/octet-stream",
      })) {
        editorFailure("ARTIFACT_HASH_MISMATCH", `素材 ${asset.id} 已丢失或未通过完整性校验`);
      }
      sources.set(asset.id, file);
      const coded = asset.geometry?.codedSize ?? snapshot.sequence.size;
      geometry.set(asset.id, { width: Number(coded[0]), height: Number(coded[1]) });
      if (asset.audioRate) assetRates.set(asset.id, Number(asset.audioRate));
      if (!asset.videoTimeBase) continue;
      const header = await this.frameIndex.ensure(asset.sha256, file);
      const clock = await this.frameIndex.clock(
        {
          id: asset.id, name: asset.id, item: 1,
          source: { sha256: asset.sha256, bytes: "0", mediaType: "application/octet-stream" },
          info: {
            format: "", duration: 0, frames: header.frames,
            width: Number(coded[0]), height: Number(coded[1]),
            fps: null, timeBase: { num: Number(asset.videoTimeBase[0]), den: Number(asset.videoTimeBase[1]) },
            video: true, audio: !!asset.audioRate, sampleRate: asset.audioRate ?? 0, streams: [],
          },
        },
        file,
        { start: 0, end: header.frames },
        new AbortController().signal,
      );
      const spans: FrameSpan[] = [];
      for (let i = 0; i < clock.ticks.length - 1; i++) {
        spans.push({ pts: BigInt(clock.ticks[i]!), duration: BigInt(clock.ticks[i + 1]! - clock.ticks[i]!) });
      }
      indexes.set(asset.id, PresentationIndex.of(
        spans, Ratio.reduced(Number(asset.videoTimeBase[0]), Number(asset.videoTimeBase[1])),
      ));
    }
    return { sources, geometry, indexes, assetRates };
  }

  /**
   * Write an interchange document for a revision.
   *
   * The document describes the timeline and carries no media, so it needs no
   * approval. It is checked after it is written: a document that does not
   * parse back as its format is refused rather than delivered.
   */
  async interchange(
    projectId: string,
    revisionId: string,
    format: "otio" | "edl" | "csv" | "srt" | "vtt",
    range?: readonly [number, number],
  ): Promise<{ format: "otio" | "edl" | "csv" | "srt" | "vtt"; mediaType: string; text: string; clips: number }> {
    const project = this.projects.project(projectId);
    const snapshot = await this.snapshots.read(this.projects.revision(projectId, revisionId).blob);
    if (format === "srt" || format === "vtt") {
      const captions = writeCaptions(snapshot, format, range);
      return { format: captions.format, mediaType: captions.mediaType, text: captions.text, clips: captions.clips };
    }
    const result = format === "otio"
      ? writeOtio(snapshot, project.name)
      : format === "csv"
        ? writeMarkersCsv(snapshot)
        : writeEdl(snapshot, project.name);
    // A caption file is not an interchange document, so it is not checked as
    // one; a marker CSV carries no timeline to parse back.
    if (format !== "csv") verifyInterchange(result, clipMappings(snapshot).length);
    return { format: result.format, mediaType: result.mediaType, text: result.text, clips: result.clips };
  }

  /** Discard a candidate. Its revisions stay recorded until collection runs. */
  async discardCandidate(projectId: string, candidateId: string): Promise<Candidate> {
    return this.scheduler.write(projectId, async () => {
      return this.candidates.markDiscarded(candidateId);
    });
  }

  /**
   * Open the service for a workstation directory, taking the single-writer
   * lease first. A second daemon on the same directory fails here rather than
   * racing the first one for the same projects.
   */
  static open(
    root: string,
    cas: ContentAddressedStore,
    file = "ave.sqlite",
    options: NativeServiceOptions = {},
  ): { service: NativeProjectService; lease: WriterLease } {
    const lease = WriterLease.acquire(root);
    try {
      const db = new DatabaseSync(join(root, file));
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      return { service: new NativeProjectService(db, cas, root, options), lease };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  /** Record a published snapshot so a later collection may consider it. */
  private notePublished(hash: string): void {
    this.snapshots.notePublished(hash);
    this.projects.notePublished(hash);
  }

  private creationRequest(device: string, requestId: string, requestHash: string): NativeProjectView | undefined {
    const row = this.db.prepare(
      "SELECT request_hash,project_id FROM native_create_requests WHERE device=? AND request_id=?",
    ).get(device, requestId) as { request_hash: string; project_id: string } | undefined;
    if (!row) return undefined;
    if (row.request_hash !== requestHash) {
      editorFailure("IDEMPOTENCY_CONFLICT", "同一建工程请求编号不能用于不同的参数");
    }
    return this.projects.view(this.projects.project(row.project_id));
  }

  /** Place registered media in full, using the same presentation index as rendering. */
  async createFromMedia(
    input: NativeCreateFromMedia & { readonly device: string; readonly signal?: AbortSignal },
  ): Promise<NativeProjectView> {
    const requestHash = sha256Json({
      name: input.name, size: input.size, fps: input.fps,
      audioRate: input.audioRate, assets: input.assets,
    });
    return this.scheduler.write(`project-create:${input.device}:${input.requestId}`, async () => {
      const prior = this.creationRequest(input.device, input.requestId, requestHash);
      if (prior) return prior;
      const fps = Ratio.reduced(input.fps[0], input.fps[1]);
      const ids = new Set<string>();
      for (const item of input.assets) {
        if (ids.has(item.id)) editorFailure("INVALID_ARGUMENT", `素材 ID ${item.id} 重复`);
        ids.add(item.id);
      }
      const assets: Asset[] = [];
      const clips: Clip[] = [];
      let outputStart = 0n;
      const safeEnd = BigInt(Number.MAX_SAFE_INTEGER);
      for (const item of input.assets) {
        if (input.signal?.aborted) editorFailure("CANCELLED", "建工程已取消");
        const registered = await registerStoredMedia(this.cas, {
          sha256: item.sha256, bytes: item.bytes, mediaType: item.mediaType,
        }, { id: item.id }, input.signal);
        if (!registered.videoTimeBase) {
          editorFailure(
            "CAPABILITY_UNAVAILABLE",
            `素材 ${item.id} 没有视频时基；当前 createFromMedia 只接受带画面的媒体`,
          );
        }
        const presentation = await presentationIndex(
          this.frameIndex,
          registered,
          this.cas.pathFor(registered),
          input.signal,
        );
        const sourceLength = presentation.endPts - presentation.firstPts;
        const timeBase = Ratio.reduced(registered.videoTimeBase[0], registered.videoTimeBase[1]);
        const outputLength = Ratio.of(
          sourceLength * timeBase.num * fps.num,
          timeBase.den * fps.den,
        );
        if (outputLength.den !== 1n) {
          editorFailure(
            "CAPABILITY_UNAVAILABLE",
            `素材 ${item.id} 的完整时长对应 ${outputLength.toString()} 帧，不能静默取整；请先裁切或显式变速`,
          );
        }
        if (outputLength.num <= 0n || outputStart + outputLength.num > safeEnd) {
          editorFailure("SCHEMA_UNSUPPORTED", `素材 ${item.id} 的输出帧位置超出安全整数范围`);
        }
        clips.push({
          id: `clip-${clips.length + 1}`,
          assetId: item.id,
          sourcePts: [
            formatExactInteger(presentation.firstPts),
            formatExactInteger(presentation.endPts),
          ],
          frames: [
            formatExactInteger(outputStart),
            formatExactInteger(outputStart + outputLength.num),
          ],
        });
        outputStart += outputLength.num;
        assets.push({
          id: registered.id,
          sha256: registered.sha256,
          videoTimeBase: [registered.videoTimeBase[0], registered.videoTimeBase[1]],
          ...(registered.audioRate ? { audioRate: registered.audioRate } : {}),
          ...(registered.audioChannels ? { audioChannels: registered.audioChannels } : {}),
          ...(registered.geometry ? {
            geometry: {
              codedSize: [registered.geometry.codedSize[0], registered.geometry.codedSize[1]],
              rotation: registered.geometry.rotation,
              pixelAspect: [registered.geometry.pixelAspect[0], registered.geometry.pixelAspect[1]],
            },
          } : {}),
          ...(registered.color ? { color: { ...registered.color } } : {}),
        });
      }
      return this.create({
        name: input.name,
        actor: "owner",
        snapshot: {
          format: "ave",
          schemaVersion: 1,
          assets,
          fonts: [],
          sequence: {
            id: "seq-1",
            size: input.size,
            fps: input.fps,
            audioRate: input.audioRate,
            tracks: [
              { id: "main-av", kind: "linked-av", clips },
              { id: "captions", kind: "caption", cues: [] },
            ],
          },
          constraints: [],
          annotations: [],
          markers: [],
        },
        onCommit: (db, projectId) => {
          db.prepare("INSERT INTO native_create_requests VALUES(?,?,?,?)")
            .run(input.device, input.requestId, requestHash, projectId);
        },
      });
    });
  }

  async create(input: CreateNativeProject): Promise<NativeProjectView> {
    // Validate before anything is written, so a rejected project leaves nothing.
    const snapshot = parseSnapshot(input.snapshot);
    const now = Date.now();
    const projectId = randomUUID();
    const branchId = randomUUID();
    const revisionId = randomUUID();
    const stored = await this.snapshots.publish(snapshot);
    this.notePublished(stored.hash);

    const project: NativeProject = {
      id: projectId,
      name: input.name,
      createdAt: now,
      updatedAt: now,
      backend: "native",
      version: 1,
      activeBranch: branchId,
    };
    const revision: NativeRevision = {
      id: revisionId,
      project: projectId,
      branch: branchId,
      parent: null,
      contentHash: stored.hash,
      blob: stored.blob,
      label: "创建工程",
      createdAt: now,
      actor: input.actor ?? "owner",
      requestId: null,
      baseRevision: null,
      result: null,
    };
    const branch = { id: branchId, project: projectId, name: "主线", head: revisionId, fork: null };
    this.projects.createProject(project, branch, revision,
      input.onCommit ? db => input.onCommit?.(db, projectId) : undefined);
    return this.projects.view(project);
  }

  async updateMetadata(id:string, version:number, name?:string) {
    return this.scheduler.write(id, async () => this.projects.updateMetadata(id,version,name));
  }

  async attachMedia(input: {project:string; version:number; requestId:string; assets:NativeCreateFromMedia["assets"]}, device:string, signal?:AbortSignal) {
    const view=await this.get(input.project,input.version);
    const snapshot=await this.snapshot(input.project,view.head.id);
    const track=snapshot.sequence.tracks.find(t=>t.kind==="linked-av");
    if(!track || !("clips" in track)) return editorFailure("CAPABILITY_UNAVAILABLE","工程缺少音视频轨道");
    let atFrame=track.clips.reduce((end,c)=>Math.max(end,Number(c.frames[1])),0);
    const operations: unknown[]=[];
    for (const item of input.assets) {
      const asset=await registerStoredMedia(this.cas,{sha256:item.sha256,bytes:item.bytes,mediaType:item.mediaType},{id:item.id},signal);
      if(!asset.videoTimeBase) return editorFailure("CAPABILITY_UNAVAILABLE","请选择带画面的视频");
      const pts=await presentationIndex(this.frameIndex,asset,this.cas.pathFor(asset),signal);
      const [n,d]=asset.videoTimeBase;
      const [f,g]=snapshot.sequence.fps;
      const duration=Ratio.of((pts.endPts-pts.firstPts)*BigInt(n)*BigInt(f),BigInt(d)*BigInt(g));
      if(duration.den!==1n) return editorFailure("CAPABILITY_UNAVAILABLE","素材时长与工程帧率不匹配");
      const {id,sha256,videoTimeBase,audioRate,audioChannels,geometry,color}=asset;
      operations.push({op:"asset.bind",assetId:id,sha256,videoTimeBase,audioRate,audioChannels,geometry,color},
        {op:"clip.place",assetId:id,trackId:track.id,clipId:"clip-"+id,atFrame,
          sourcePts:[formatExactInteger(pts.firstPts),formatExactInteger(pts.endPts)]});
      atFrame+=Number(duration.num);
    }
    return (await this.edit({project:input.project,expectedVersion:input.version,baseRevision:view.head.id,
      requestId:input.requestId,operations:JSON.parse(JSON.stringify(operations)),device,actor:"owner",label:"导入视频"})).view;
  }

  async get(projectId: string, version?: number): Promise<NativeProjectView> {
    return this.projects.view(this.projects.project(projectId, version));
  }

  /** One revision of a project, for a caller that walks the revision chain. */
  revisionOf(projectId: string, revisionId: string): NativeRevision {
    return this.projects.revision(projectId, revisionId);
  }

  /** Every native project, newest first. */
  listProjects(offset = 0, limit = 100): NativeProjectView[] {
    return this.projects.listProjects(offset, limit).map(project => this.projects.view(project));
  }

  /** The revision chain of a project, newest first. */
  revisions(projectId: string): NativeRevision[] {
    const project = this.projects.project(projectId);
    const chain: NativeRevision[] = [];
    let id: string | null = this.projects.activeBranch(project).head;
    while (id && chain.length < 4096) {
      const revision = this.projects.revision(projectId, id);
      chain.push(revision);
      id = revision.parent;
    }
    return chain;
  }

  async snapshot(projectId: string, revisionId?: string): Promise<Snapshot> {
    const project = this.projects.project(projectId);
    const head = this.projects.activeBranch(project);
    const revision = this.projects.revision(projectId, revisionId ?? head.head);
    return this.snapshots.read(revision.blob);
  }

  /**
   * Apply a batch.
   *
   * Writes to one project are serialised. Inside the lock the request key is
   * checked for a previous commit, the base revision and version are verified,
   * the batch is evaluated on a copy, the result is published, and only then is
   * the revision registered. A retry of the same request returns the committed
   * result instead of applying the batch twice.
   */
  async edit(input: NativeEdit): Promise<NativeEditResult> {
    return this.scheduler.write(input.project, async () => {
      const target = `${input.project}:${input.branch ?? "active"}${input.device ? ":" + input.device : ""}`;
      const requestHash = sha256Json({
        baseRevision: input.baseRevision,
        expectedVersion: input.expectedVersion,
        operations: input.operations,
        ...(input.label ? { label: input.label } : {}),
      });

      // Idempotency: the same key with the same body returns what was
      // committed; the same key with a different body is refused.
      const previous = this.projects.idempotency(input.requestId, target);
      if (previous) {
        if (previous.requestHash !== requestHash) {
          editorFailure("IDEMPOTENCY_CONFLICT", "同一请求编号不能用于不同的操作内容");
        }
        const project = this.projects.project(input.project);
        const committed = this.projects.revision(input.project, previous.revision);
        return {
          view: this.projects.view(project),
          apply: previous.noChange ? unchanged(await this.snapshots.read(committed.blob)) : await this.replay(committed),
          replayed: true,
        };
      }

      const project = this.projects.project(input.project, input.expectedVersion);
      const branch = input.branch
        ? this.projects.branch(input.project, input.branch)
        : this.projects.activeBranch(project);

      // The base revision must be the branch's current head. A batch based on
      // anything else would silently drop whatever happened in between.
      if (branch.head !== input.baseRevision) {
        editorFailure("REVISION_CONFLICT", "基线修订已不是当前分支头，请先同步最新版本");
      }

      const base = this.projects.revision(input.project, branch.head);
      const before = await this.snapshots.read(base.blob);
      const operations = parseOperations(input.operations);
      await this.verifyAssetBindings(operations);
      const request: EditRequest = {
        requestId: input.requestId,
        baseRevision: input.baseRevision,
        expectedVersion: input.expectedVersion,
        ...(input.label ? { label: input.label } : {}),
        operations,
      };
      const result = apply(before, request);

      if (this.snapshots.hashOf(result.snapshot) === base.contentHash) {
        this.projects.recordIdempotency({
          requestId: input.requestId, target, requestHash, revision: base.id, noChange: true, createdAt: Date.now(),
        });
        return { view: this.projects.view(project), apply: unchanged(before), replayed: false };
      }

      // Publish content before anything references it.
      const stored = await this.snapshots.publish(result.snapshot);
    this.notePublished(stored.hash);
      const now = Date.now();
      const revision: NativeRevision = {
        id: randomUUID(),
        project: project.id,
        branch: branch.id,
        parent: branch.head,
        contentHash: stored.hash,
        blob: stored.blob,
        label: input.label ?? "批量剪辑",
        createdAt: now,
        actor: input.actor ?? "owner",
        requestId: input.requestId,
        baseRevision: input.baseRevision,
        result: {
          diff: result.diff.map(entry => ({ ...entry })),
          // Ranges are exact integers; store them as strings so a value beyond
          // the safe range survives the JSON round trip.
          affected: result.affected.map(range => ({
            start: range.start.toString(),
            end: range.end.toString(),
            reason: range.reason,
          })),
          anchorMap: result.anchorMap.map(anchor => ({
            id: anchor.id,
            kind: anchor.kind,
            ...(anchor.before ? { before: { frames: [...anchor.before.frames], ...(anchor.before.sourcePts ? { sourcePts: [...anchor.before.sourcePts] } : {}) } } : {}),
            ...(anchor.after ? { after: { frames: [...anchor.after.frames], ...(anchor.after.sourcePts ? { sourcePts: [...anchor.after.sourcePts] } : {}) } } : {}),
          })),
          created: [...result.created],
        },
      };
      const nextBranch = { ...branch, head: revision.id };
      // The store re-checks the version inside its transaction and advances it.
      const nextProject = this.projects.commitRevision(project.id, input.expectedVersion, nextBranch, revision, {
        requestId: input.requestId,
        target,
        requestHash,
        revision: revision.id,
        createdAt: now,
      });

      return { view: this.projects.view(nextProject), apply: result, replayed: false };
    });
  }

  /**
   * Rebuild the result of an already committed request.
   *
   * A retry returns what was actually committed rather than re-deriving it, so
   * a second call can never produce a different outcome than the first. The
   * difference is read back from the revision, which is why it is stored there.
   */
  private async replay(committed: NativeRevision): Promise<ApplyResult> {
    if (!committed.result) {
      editorFailure("WORKFLOW_STATE", "该修订没有保存操作结果，无法重放");
    }
    const after = await this.snapshots.read(committed.blob);
    // The stored result was validated by the revision schema on read, so it
    // is already the right shape; only the exact integers need restoring.
    const stored = committed.result;
    return {
      snapshot: after,
      diff: stored.diff,
      affected: stored.affected.map(range => ({
        start: BigInt(range.start),
        end: BigInt(range.end),
        reason: range.reason,
      })),
      anchorMap: stored.anchorMap,
      created: stored.created,
    };
  }

  async undo(projectId: string, expectedVersion: number): Promise<NativeProjectView> {
    return this.scheduler.write(projectId, async () => {
      const project = this.projects.project(projectId, expectedVersion);
      const branch = this.projects.activeBranch(project);
      const head = this.projects.revision(projectId, branch.head);
      if (!head.parent) editorFailure("WORKFLOW_STATE", "没有可以撤销的修改");
      const redo = [branch.head, ...this.projects.redoStack(branch.id)];
      const next = this.projects.moveHead(projectId, expectedVersion, { ...branch, head: head.parent }, redo);
      return this.projects.view(next);
    });
  }

  async redo(projectId: string, expectedVersion: number): Promise<NativeProjectView> {
    return this.scheduler.write(projectId, async () => {
      const project = this.projects.project(projectId, expectedVersion);
      const branch = this.projects.activeBranch(project);
      const stack = this.projects.redoStack(branch.id);
      const target = stack[0];
      if (!target) editorFailure("WORKFLOW_STATE", "没有可以重做的修改");
      const next = this.projects.moveHead(projectId, expectedVersion, { ...branch, head: target }, stack.slice(1));
      return this.projects.view(next);
    });
  }

  /** Fork a branch at a revision. The new branch does not become active. */
  async fork(projectId: string, expectedVersion: number, name: string, from?: string): Promise<NativeProjectView> {
    return this.scheduler.write(projectId, async () => {
      const project = this.projects.project(projectId, expectedVersion);
      const origin = this.projects.activeBranch(project);
      const revision = this.projects.revision(projectId, from ?? origin.head);
      const branch = { id: randomUUID(), project: projectId, name, head: revision.id, fork: origin.id };
      const next = this.projects.addBranch(projectId, expectedVersion, branch);
      return this.projects.view(next);
    });
  }

  async switchBranch(projectId: string, expectedVersion: number, branchId: string): Promise<NativeProjectView> {
    return this.scheduler.write(projectId, async () => {
      // Read first so a stale version is refused before anything is touched.
      this.projects.project(projectId, expectedVersion);
      const target = this.projects.branch(projectId, branchId);
      const next = this.projects.moveHead(
        projectId,
        expectedVersion,
        target,
        this.projects.redoStack(branchId),
        { activeBranch: branchId },
      );
      return this.projects.view(next);
    });
  }

  /**
   * Remove snapshot content that no revision references.
   *
   * Only snapshots this service published are considered. Original media,
   * fonts and every other object in the store are left alone: a project's
   * source material is never a candidate for collection.
   *
   * A crash between publishing content and recording its revision leaves an
   * object nothing points at. Running this after recovery removes it without
   * touching anything a revision still needs, including revisions reachable
   * only through undo, redo or a forked branch.
   */
  async collectOrphans(options: { dryRun?: boolean } = {}): Promise<{ removedBlobs: number; reclaimedBytes: bigint }> {
    await this.scheduler.drain();
    const reachable = [
      ...this.projects.reachableSnapshotBlobs().map(blob => blob.sha256),
      ...this.candidates.reachableBlobs().map(blob => blob.sha256),
    ];
    const referenced = new Set(reachable);
    // Only snapshots this service published are candidates. Original media is
    // referenced by a project document rather than by a snapshot blob, so it
    // never appears in the reference set above and must not be inferred to be
    // collectable: a project's source material is not this collector's to
    // remove.
    const candidates = this.projects.publishedSnapshots();
    return this.cas.garbageCollect(referenced, { ...options, candidates });
  }

  /** Stop preview expiry and finish upload/render cleanup already in flight. */
  async drain() {
    clearTimeout(this.previewDeadline);
    this.previewDeadline = undefined;
    await this.media.drain();
    await this.scheduler.drain();
    await this.frameIndex.drain();
    // A render may have published a preview while the drain was waiting.
    clearTimeout(this.previewDeadline);
    this.previewDeadline = undefined;
  }
}
