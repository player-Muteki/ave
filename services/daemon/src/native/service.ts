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
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { editorFailure } from "@ave/contracts";
import { DatabaseSync } from "node:sqlite";
import { Serial } from "../serial.js";
import { SnapshotStore } from "./snapshot-store.js";
import { WriterLease } from "./writer-lease.js";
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
  private readonly writers = new Serial();
  private readonly cas: ContentAddressedStore;

  constructor(db: DatabaseSync, cas: ContentAddressedStore) {
    this.cas = cas;
    this.snapshots = new SnapshotStore(cas);
    this.projects = new NativeProjectStore(db);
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
      return { service: new NativeProjectService(db, cas), lease };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  async create(input: CreateNativeProject): Promise<NativeProjectView> {
    // Validate before anything is written, so a rejected project leaves nothing.
    const snapshot = parseSnapshot(input.snapshot);
    const now = Date.now();
    const projectId = randomUUID();
    const branchId = randomUUID();
    const revisionId = randomUUID();
    const stored = await this.snapshots.publish(snapshot);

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
    this.projects.createProject(project, branch, revision);
    return this.projects.view(project);
  }

  async get(projectId: string, version?: number): Promise<NativeProjectView> {
    return this.projects.view(this.projects.project(projectId, version));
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
    return this.writers.run(input.project, async () => {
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
    return this.writers.run(projectId, async () => {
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
    return this.writers.run(projectId, async () => {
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
    return this.writers.run(projectId, async () => {
      const project = this.projects.project(projectId, expectedVersion);
      const origin = this.projects.activeBranch(project);
      const revision = this.projects.revision(projectId, from ?? origin.head);
      const branch = { id: randomUUID(), project: projectId, name, head: revision.id, fork: origin.id };
      const next = this.projects.addBranch(projectId, expectedVersion, branch);
      return this.projects.view(next);
    });
  }

  async switchBranch(projectId: string, expectedVersion: number, branchId: string): Promise<NativeProjectView> {
    return this.writers.run(projectId, async () => {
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
    await this.writers.drain();
    const referenced = new Set(this.projects.reachableSnapshotBlobs().map(blob => blob.sha256));
    return this.cas.garbageCollect(referenced, options);
  }

  /** Close the write lock. */
  async drain() {
    await this.writers.drain();
  }
}
