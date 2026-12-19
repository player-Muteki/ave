/**
 * The native project service.
 *
 * This is the only entry point that changes native project state. It owns the
 * ordering guarantees the plan requires: writes to one target are serialised,
 * a request is identified by its key rather than by the caller's retry, a
 * batch is checked against the revision and version it claims to be based on,
 * and content is published before anything references it.
 *
 * The native backend never falls back to the legacy engine. When it fails it
 * reports the original reason, so a problem is not disguised as a successful
 * edit by a different engine.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sha256Json } from "@ave/cas";
import { apply, type ApplyResult, type EditRequest } from "@ave/ave-engine";
import { clipMappings } from "@ave/project-model";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { editorFailure } from "@ave/contracts";
import { DatabaseSync } from "node:sqlite";
import { Scheduler } from "./scheduler.js";
import type { RenderCache } from "./cache.js";
import { probeCapabilities, type Capabilities } from "./pixelweave.js";
import { SnapshotStore } from "./snapshot-store.js";
import { WriterLease } from "./writer-lease.js";
import { CandidateStore, staleReport, type Candidate, type StaleReport } from "./candidates.js";
import {
  MigrationRecordStore, resumable,
  type MigrationRecord,
} from "./migration-records.js";
import { batchesOf, replay, type ReplayResult } from "./replay.js";
import { MIGRATOR_VERSION } from "./legacy-migrate.js";
import {
  approvalDigest, deliver,
  type Approval, type ApprovalSubject,
} from "./deliver.js";
import { Staging } from "./staging.js";
import { verifyInterchange, writeCaptions, writeEdl, writeMarkersCsv, writeOtio } from "./interchange.js";
import { plan } from "@ave/ave-engine";
import { PresentationIndex, Ratio, sequenceFrames, type FrameSpan } from "@ave/project-model";
import { FrameIndex } from "../frame-index.js";
import {
  NativeProjectStore,
  type NativeProject,
  type NativeProjectView,
  type NativeRevision,
} from "./project-store.js";
import type { ContentAddressedStore } from "@ave/cas";

export interface CreateNativeProject {
  readonly name: string;
  readonly snapshot: unknown;
  readonly actor?: "owner" | "operator" | "pi";
  /**
   * Where this project came from, when a migration produced it. It is recorded
   * in the same transaction as the project, so a migrated project always
   * carries the hash of the document it was made from.
   */
  readonly origin?: {
    readonly sourceSha256: string;
    readonly legacyProject: string;
    readonly legacyRevision: string;
    readonly mapping: readonly { legacy: string; kind: string; native: string | null; reason?: string }[];
    readonly legacyFrames: number;
    readonly nativeFrames: number;
    readonly legacyCuts: readonly number[];
    readonly nativeCuts: readonly number[];
    readonly legacySamples: number;
    readonly nativeSamples: number;
    readonly lostEditability: readonly { subject: string; lost: string }[];
    readonly backupDirectory: string;
    readonly backupMedia: number;
  };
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
}

export interface NativeEditResult {
  readonly view: NativeProjectView;
  readonly apply: ApplyResult;
  /** True when this call returned an already committed result. */
  readonly replayed: boolean;
}

export class NativeProjectService {
  private readonly snapshots: SnapshotStore;
  private readonly projects: NativeProjectStore;
  private readonly candidates: CandidateStore;
  private readonly migrations: MigrationRecordStore;
  private readonly scheduler: Scheduler;
  private readonly cache?: RenderCache;
  private readonly pixelweaveExecutable?: string;
  private readonly cas: ContentAddressedStore;
  private readonly staging: Staging;
  private readonly frameIndex: FrameIndex;
  /** Exports waiting for an approval, by the digest that was requested. */
  private readonly pendingExports = new Map<string, {
    subject: ApprovalSubject;
    request: {
      project: string;
      revision: string;
      range?: readonly [number, number];
      format: "h264" | "png" | "lossless";
      quality?: number;
      burnCaptions?: boolean;
    };
    projectId: string;
    revision: string;
    snapshot: Snapshot;
    expiresAt: number;
  }>();

  /**
   * @param stagingRoot where disposable render directories go. It is explicit
   *   because a default would put temporaries wherever the process happened to
   *   start, which is never where they belong.
   */
  constructor(
    db: DatabaseSync,
    cas: ContentAddressedStore,
    stagingRoot: string,
    options: {
      readonly scheduler?: Scheduler;
      readonly cache?: RenderCache;
      readonly pixelweaveExecutable?: string;
    } = {},
  ) {
    this.cas = cas;
    this.scheduler = options.scheduler ?? new Scheduler();
    this.cache = options.cache;
    this.pixelweaveExecutable = options.pixelweaveExecutable;
    this.snapshots = new SnapshotStore(cas);
    this.projects = new NativeProjectStore(db);
    this.candidates = new CandidateStore(db);
    this.migrations = new MigrationRecordStore(db);
    this.staging = new Staging(stagingRoot, db);
    this.frameIndex = new FrameIndex(db);
  }

  /** Probe read-only PixelWeave capabilities using daemon-owned binary configuration. */
  async pixelweaveCapabilities(): Promise<{ available: boolean; capabilities?: Capabilities; reason?: string }> {
    if (!this.pixelweaveExecutable) {
      return { available: false, reason: "PixelWeave 未配置可执行路径" };
    }
    try {
      const capabilities = await probeCapabilities({ executable: this.pixelweaveExecutable });
      return { available: true, capabilities };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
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
      const requestHash = sha256Json({ operations: input.operations });
      // A repeated request id returns what it already produced. A model repeats
      // a call when a reply is lost, and applying it twice would advance the
      // candidate for a request the user only made once.
      const previous = this.candidates.idempotency(input.requestId, candidate.id);
      if (previous) {
        if (previous.requestHash !== requestHash) {
          editorFailure("IDEMPOTENCY_CONFLICT", "同一请求编号不能用于不同的操作内容");
        }
        const committed = this.candidates.revision(candidate.id, previous.revision);
        if (committed) {
          const after = await this.snapshots.read(committed.blob);
          return {
            candidate: this.candidates.get(input.project, input.candidate),
            apply: { snapshot: after, diff: [], affected: [], anchorMap: [], created: [] },
            replayed: true,
          };
        }
      }
      input.signal?.throwIfAborted();
      const baseRevision = this.candidates.revision(candidate.id, candidate.head);
      const before = await this.snapshots.read(
        baseRevision?.blob ?? this.projects.revision(input.project, candidate.head).blob,
      );
      const result = apply(before, {
        requestId: input.requestId,
        baseRevision: candidate.head,
        expectedVersion: input.expectedVersion,
        ...(input.label ? { label: input.label } : {}),
        operations: input.operations as EditRequest["operations"],
      });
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
      );
      this.candidates.recordIdempotency(input.requestId, candidate.id, requestHash, revision.id);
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
        target: `${projectId}:adopt:${candidateId}`,
        requestHash: stored.hash,
        revision: revision.id,
        createdAt: now,
      });
      const adopted = this.candidates.markAdopted(candidate.id, revision.id);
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
  async requestExport(input: {
    project: string;
    revision: string;
    range?: readonly [number, number];
    format: "h264" | "png" | "lossless";
    quality?: number;
    burnCaptions?: boolean;
  }): Promise<{ digest: string; summary: string; planDigest: string; revision: string; frames: [number, number]; expiresAt: number }> {
    const project = this.projects.project(input.project);
    const branch = this.projects.activeBranch(project);
    if (branch.head !== input.revision) {
      editorFailure("REVISION_CONFLICT", "导出必须针对当前修订，请先同步最新版本");
    }
    const snapshot = await this.snapshots.read(this.projects.revision(input.project, input.revision).blob);
    // A request records what would be rendered and asks for an approval. It
    // does not compile a plan, because compiling a plan needs the media's
    // presentation indexes, and a request must not start a decoder.
    //
    // The summary therefore promises only what is known without decoding: the
    // revision, the range and the format. The plan is compiled at approval
    // time, and the approval is re-checked against it there, so an approval
    // cannot be granted for a plan nobody has seen.
    const total = sequenceFrames(snapshot);
    const frames: [number, number] = input.range
      ? [Number(input.range[0]), Number(input.range[1])]
      : [0, Number(total)];
    if (frames[1] > Number(total) || frames[1] <= frames[0]) {
      editorFailure("INVALID_ARGUMENT", "导出范围超出成片");
    }
    const contentHash = this.projects.revision(input.project, input.revision).contentHash;
    const subject: ApprovalSubject = {
      projectId: input.project,
      revision: input.revision,
      // The plan is not compiled yet, so the request is bound to the content
      // hash of the revision and the parameters, not to a plan digest.
      planDigest: contentHash,
      frames,
      profile: "master",
      encoding: input.format,
    };
    const digest = approvalDigest(subject);
    const expiresAt = Date.now() + 30 * 60_000;
    this.pendingExports.set(digest, {
      subject, request: input, projectId: input.project, revision: input.revision,
      snapshot, expiresAt,
    });
    return {
      digest,
      summary: [
        "导出 " + input.format,
        "修订 " + input.revision.slice(0, 8),
        "内容 " + contentHash.slice(0, 12),
        "帧 " + frames[0] + "–" + (frames[1] - 1),
      ].join(" · "),
      planDigest: contentHash,
      revision: input.revision,
      frames,
      expiresAt,
    };
  }

  /**
   * Approve or refuse a pending export.
   *
   * A refused, expired or changed request produces nothing. An approval is
   * re-checked against the subject right before the render, so a request whose
   * inputs moved cannot be approved after the fact.
   */
  async approveExport(input: { project: string; digest: string; allow: boolean; signal?: AbortSignal }): Promise<{
    blob: { sha256: string; bytes: string; mediaType: string };
    qa: { decodedFrames: number; video: boolean; audio: boolean; duration: number };
  } | null> {
    const pending = this.pendingExports.get(input.digest);
    if (!pending) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    if (Date.now() >= pending.expiresAt) {
      this.pendingExports.delete(input.digest);
      editorFailure("APPROVAL_EXPIRED", "审批已过期");
    }
    // The project must still be where the request was made.
    const project = this.projects.project(input.project);
    if (this.projects.activeBranch(project).head !== pending.revision) {
      this.pendingExports.delete(input.digest);
      editorFailure("REVISION_CONFLICT", "工程版本已更新，请重新申请审批");
    }
    if (!input.allow) {
      this.pendingExports.delete(input.digest);
      return null;
    }
    // The approval is bound to the request's subject, not to the plan that is
    // compiled below. The subject names the revision's content hash, the range
    // and the format, which is exactly what the approver was shown, so the
    // check at delivery time compares the same thing the request promised.
    const approval: Approval = {
      subject: pending.subject,
      digest: input.digest,
      granted: true,
      expiresAt: pending.expiresAt,
    };
    // The plan is compiled now, from the real media, and the approval is
    // checked against it. A request that was approved for one plan cannot
    // render another.
    const { sources, geometry, indexes, assetRates } = await this.resolveSources(pending.snapshot);
    const request = pending.request;
    const renderPlan = plan(pending.snapshot, {
      ...(request.range ? { range: { start: BigInt(request.range[0]), end: BigInt(request.range[1]) } } : {}),
      profile: {
        kind: "master" as const,
        width: Number(pending.snapshot.sequence.size[0]),
        height: Number(pending.snapshot.sequence.size[1]),
        fps: [Number(pending.snapshot.sequence.fps[0]), Number(pending.snapshot.sequence.fps[1])] as const,
      },
      encoding: request.format === "png"
        ? { kind: "png" as const, depth: 8 as const }
        : request.format === "lossless"
          ? { kind: "lossless" as const, audio: "none" as const }
          : { kind: "h264" as const, quality: request.quality ?? 80, audio: "aac" as const },
      indexes,
      ...(request.burnCaptions === undefined ? {} : { burnCaptions: request.burnCaptions }),
    });
    const mediaType = request.format === "png"
      ? "image/png"
      : request.format === "lossless"
        ? "video/x-matroska"
        : "video/mp4";
    const resources = [...new Set(pending.snapshot.assets.map(a => a.sha256))].sort();
    const specification = JSON.stringify({
      format: request.format,
      quality: request.quality ?? null,
      burnCaptions: request.burnCaptions ?? true,
      sampleRate: Number(pending.snapshot.sequence.audioRate),
    });
    const cacheInput = { plan: renderPlan, resources, specification };
    const cached = await this.cache?.lookup(cacheInput);
    if (cached) {
      this.pendingExports.delete(input.digest);
      const framesCount = renderPlan.frames[1] - renderPlan.frames[0];
      const fps = renderPlan.profile.kind === "frame" ? ([1, 1] as const) : renderPlan.profile.fps;
      return {
        blob: { sha256: cached.blob.sha256, bytes: cached.blob.bytes, mediaType: cached.blob.mediaType },
        qa: {
          decodedFrames: framesCount,
          video: true,
          audio: renderPlan.audio.length > 0 && request.format === "h264",
          duration: (framesCount * fps[1]) / fps[0],
        },
      };
    }

    const delivered = await this.scheduler.render(
      renderPlan.digest,
      childSignal => deliver({
        plan: renderPlan,
        projectId: pending.projectId,
        revision: pending.revision,
        // The delivery checks the approval against the subject it was granted
        // for. The plan is what gets rendered; the subject is what was approved.
        approval,
        subject: pending.subject,
        cas: this.cas,
        staging: this.staging,
        sources,
        geometry,
        assetRates,
        sampleRate: Number(pending.snapshot.sequence.audioRate),
        signal: childSignal,
      }),
      { key: renderPlan.digest, priority: "background", signal: input.signal },
    );
    this.pendingExports.delete(input.digest);
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(delivered.file);
    const blob = await this.cas.putBytes(bytes, mediaType);
    await this.cache?.store(cacheInput, blob);
    await this.staging.release(delivered.directory);
    return {
      blob: { sha256: blob.sha256, bytes: blob.bytes, mediaType: blob.mediaType },
      qa: {
        decodedFrames: delivered.qa.decodedFrames,
        video: delivered.qa.video,
        audio: delivered.qa.audio,
        duration: delivered.qa.duration,
      },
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
  static open(root: string, cas: ContentAddressedStore, file = "ave.sqlite"): { service: NativeProjectService; lease: WriterLease } {
    const lease = WriterLease.acquire(root);
    try {
      const db = new DatabaseSync(join(root, file));
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      return { service: new NativeProjectService(db, cas, root), lease };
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
    this.projects.createProject(project, branch, revision, input.origin ? () => {
      const record: MigrationRecord = {
        project: projectId,
        sourceSha256: input.origin!.sourceSha256,
        migratorVersion: MIGRATOR_VERSION,
        legacyProject: input.origin!.legacyProject,
        legacyRevision: input.origin!.legacyRevision,
        mapping: input.origin!.mapping.map(entry => ({
          legacy: entry.legacy,
          kind: entry.kind as MigrationRecord["mapping"][number]["kind"],
          native: entry.native,
          ...(entry.reason ? { reason: entry.reason } : {}),
        })),
        legacyFrames: input.origin!.legacyFrames,
        nativeFrames: input.origin!.nativeFrames,
        legacyCuts: [...input.origin!.legacyCuts],
        nativeCuts: [...input.origin!.nativeCuts],
        legacySamples: input.origin!.legacySamples,
        nativeSamples: input.origin!.nativeSamples,
        lostEditability: input.origin!.lostEditability.map(entry => ({ ...entry })),
        backupDirectory: input.origin!.backupDirectory,
        backupMedia: input.origin!.backupMedia,
        createdAt: now,
      };
      this.migrations.record(record);
    } : undefined);
    return this.projects.view(project);
  }

  /** Where a native project came from, when a migration produced it. */
  migrationOf(projectId: string): MigrationRecord | undefined {
    return this.migrations.forProject(projectId);
  }

  /**
   * The legacy tool history a migrated project came from.
   *
   * It is read for display and never copied into the native project, so a
   * conclusion the legacy conversation reached about the old work cannot
   * become a statement about the new one.
   */
  legacyHistory(projectId: string) {
    return this.migrations.history(projectId);
  }

  /**
   * The project a previous migration of this document produced, when the same
   * migrator version read it. A migration that was interrupted after its
   * project was registered returns that project instead of making a second one.
   */
  migratedFrom(sourceSha256: string): MigrationRecord | undefined {
    const record = this.migrations.forSource(sourceSha256, MIGRATOR_VERSION);
    if (!record) return undefined;
    // A record written by another migrator version may mean something else.
    resumable(record);
    return record;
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
      const target = `${input.project}:${input.branch ?? "active"}`;
      const requestHash = sha256Json({
        baseRevision: input.baseRevision,
        expectedVersion: input.expectedVersion,
        operations: input.operations,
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
          apply: await this.replay(committed),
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

      const before = await this.snapshots.read(this.projects.revision(input.project, branch.head).blob);
      const request: EditRequest = {
        requestId: input.requestId,
        baseRevision: input.baseRevision,
        expectedVersion: input.expectedVersion,
        ...(input.label ? { label: input.label } : {}),
        operations: input.operations as EditRequest["operations"],
      };
      const result = apply(before, request);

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

  /** Close the write lock. */
  async drain() {
    await this.scheduler.drain();
  }
}
