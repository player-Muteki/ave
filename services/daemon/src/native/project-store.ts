/**
 * Native project persistence. Content hashes, revision IDs and monotonic
 * target versions remain separate so stale writes cannot land after undo.
 */
import type { Store } from "../store.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import type { BlobRef } from "@ave/contracts";

export const NativeProjectSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(180),
  createdAt: z.int(),
  updatedAt: z.int(),
  /** The backend that owns this project. Never switched silently. */
  backend: z.literal("native"),
  /** Monotonic per project; every visible change increments it. */
  version: z.int().positive(),
  activeBranch: z.uuid(),
});

export const NativeBranchSchema = z.strictObject({
  id: z.uuid(),
  project: z.uuid(),
  name: z.string().min(1).max(180),
  head: z.uuid(),
  /** The revision this branch was forked from, when it was forked. */
  fork: z.uuid().nullable(),
});

const exactInteger = z.union([z.number().int(), z.string().regex(/^-?(?:0|[1-9]\d*)$/)]);
const interval = z.tuple([exactInteger, exactInteger]);

/** One side of an anchor change. Mirrors the engine's `AnchorChange` shape. */
const AnchorSideSchema = z.strictObject({
  frames: interval,
  sourcePts: interval.optional(),
});

export const BatchResultSchema = z.strictObject({
  diff: z.array(z.strictObject({
    type: z.enum(["add", "remove", "modify"]),
    kind: z.enum(["asset", "clip", "caption", "layer", "marker", "track"]),
    id: z.string(),
    trackId: z.string(),
  })),
  affected: z.array(z.strictObject({ start: exactInteger, end: exactInteger, reason: z.string() })),
  anchorMap: z.array(z.strictObject({
    id: z.string(),
    kind: z.enum(["clip", "caption", "layer", "marker"]),
    before: AnchorSideSchema.optional(),
    after: AnchorSideSchema.optional(),
  })),
  created: z.array(z.string()),
});

export const NativeRevisionSchema = z.strictObject({
  id: z.uuid(),
  project: z.uuid(),
  branch: z.uuid(),
  parent: z.uuid().nullable(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  blob: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.string(), mediaType: z.string() }),
  label: z.string().max(180),
  createdAt: z.int(),
  /** Who produced it. A Pi candidate and a human edit are both revisions. */
  actor: z.enum(["owner", "operator", "pi"]),
  /** The request that produced it, for idempotency and audit. */
  requestId: z.string().max(128).nullable(),
  /** The revision this batch was based on. */
  baseRevision: z.uuid().nullable(),
  /**
   * The difference, affected ranges and anchor changes this batch produced.
   *
   * Stored with the revision so a retry of the same request returns the real
   * committed result. It is typed rather than free-form, so reading it back
   * validates the stored shape instead of trusting whatever was written.
   */
  result: BatchResultSchema.nullable(),
});


export const IdempotencyRecordSchema = z.strictObject({
  requestId: z.string().max(128),
  target: z.string().max(200),
  /** Hash of the request body, so the same key with different parameters is refused. */
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
  noChange: z.literal(true).optional(),
  createdAt: z.int(),
});

export type NativeProject = z.infer<typeof NativeProjectSchema>;
export type NativeBranch = z.infer<typeof NativeBranchSchema>;
export type BatchResult = z.infer<typeof BatchResultSchema>;
export type NativeRevision = z.infer<typeof NativeRevisionSchema>;
export type IdempotencyRecord = z.infer<typeof IdempotencyRecordSchema>;

export interface NativeProjectView {
  readonly project: NativeProject;
  readonly branches: readonly NativeBranch[];
  readonly head: NativeRevision;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export class NativeProjectStore {
  private record(project: string, branch: NativeBranch) {
    this.journal?.record({ kind: "project", project, ref: branch.head, branch: branch.id });
  }

  private transaction<T>(write: () => T): T {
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

  /**
   * Called inside every write transaction, immediately before it commits.
   * Production leaves this unset; a test uses it to interrupt a transaction
   * that has already written its rows, which is the only way to exercise
   * recovery from a half-finished commit.
   */
  beforeCommit?: () => void;

  constructor(
    private readonly db: DatabaseSync,
    private readonly journal?: Pick<Store, "transaction" | "record">,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_projects (
        id TEXT PRIMARY KEY, updated INTEGER NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_archives (
        project TEXT PRIMARY KEY REFERENCES native_projects(id), archived INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_branches (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES native_projects(id),
        doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_branches_by_project ON native_branches(project);
      CREATE TABLE IF NOT EXISTS native_revisions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES native_projects(id),
        created INTEGER NOT NULL, content_hash TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_revisions_by_project ON native_revisions(project, created DESC);
      CREATE INDEX IF NOT EXISTS native_revisions_by_hash ON native_revisions(project, content_hash);
      CREATE TABLE IF NOT EXISTS native_redo (
        branch TEXT PRIMARY KEY REFERENCES native_branches(id), doc TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_published_snapshots (
        hash TEXT PRIMARY KEY
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_idempotency (
        request_id TEXT NOT NULL, target TEXT NOT NULL, doc TEXT NOT NULL,
        PRIMARY KEY (request_id, target)
      ) STRICT;
    `);
  }

  project(id: string, version?: number): NativeProject {
    const row = this.db.prepare("SELECT doc FROM native_projects WHERE id=?").get(id) as { doc: string } | undefined;
    if (!row) editorFailure("PROJECT_NOT_FOUND", "原生工程不存在");
    const project = NativeProjectSchema.parse(JSON.parse(row.doc));
    if (version !== undefined && project.version !== version) {
      editorFailure("REVISION_CONFLICT", "工程已更新，请先同步最新版本");
    }
    return project;
  }

  /** Projects newest first. */
  updateMetadata(id: string, version: number, name?: string): NativeProjectView {
    return this.transaction(() => {
      const next = this.advance(id, version, name === undefined ? {} : {name});
      this.db.prepare("UPDATE native_projects SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), id);
      if (name === undefined) this.db.prepare("INSERT INTO native_archives VALUES(?,?)").run(id, next.updatedAt);
      this.record(id, this.activeBranch(next));
      return this.view(next);
    });
  }

  listProjects(offset = 0, limit = 100): NativeProject[] {
    const rows = this.db.prepare(
      "SELECT doc FROM native_projects WHERE id NOT IN (SELECT project FROM native_archives) ORDER BY updated DESC, id LIMIT ? OFFSET ?",
    ).all(Math.min(1000, Math.max(1, limit)), Math.max(0, offset)) as { doc: string }[];
    return rows.map(row => NativeProjectSchema.parse(JSON.parse(row.doc)));
  }

  branches(project: string): NativeBranch[] {
    const rows = this.db.prepare("SELECT doc FROM native_branches WHERE project=? ORDER BY rowid")
      .all(project) as { doc: string }[];
    return rows.map(row => NativeBranchSchema.parse(JSON.parse(row.doc)));
  }

  branch(project: string, id: string): NativeBranch {
    const found = this.branches(project).find(branch => branch.id === id);
    if (!found) editorFailure("NOT_FOUND", "分支不存在");
    return found;
  }

  activeBranch(project: NativeProject): NativeBranch {
    return this.branch(project.id, project.activeBranch);
  }

  revision(project: string, id: string): NativeRevision {
    const row = this.db.prepare("SELECT doc FROM native_revisions WHERE id=? AND project=?")
      .get(id, project) as { doc: string } | undefined;
    if (!row) editorFailure("NOT_FOUND", "找不到这个工程版本");
    return NativeRevisionSchema.parse(JSON.parse(row.doc));
  }

  /** Revisions that share a content hash. Equal works, distinct events. */
  revisionsWithContent(project: string, contentHash: string): NativeRevision[] {
    const rows = this.db.prepare("SELECT doc FROM native_revisions WHERE project=? AND content_hash=? ORDER BY created")
      .all(project, contentHash) as { doc: string }[];
    return rows.map(row => NativeRevisionSchema.parse(JSON.parse(row.doc)));
  }

  redoStack(branch: string): string[] {
    const row = this.db.prepare("SELECT doc FROM native_redo WHERE branch=?").get(branch) as { doc: string } | undefined;
    return row ? (JSON.parse(row.doc) as string[]) : [];
  }

  idempotency(requestId: string, target: string): IdempotencyRecord | undefined {
    const row = this.db.prepare("SELECT doc FROM native_idempotency WHERE request_id=? AND target=?")
      .get(requestId, target) as { doc: string } | undefined;
    return row ? IdempotencyRecordSchema.parse(JSON.parse(row.doc)) : undefined;
  }

  recordIdempotency(record: IdempotencyRecord): void {
    this.db.prepare("INSERT INTO native_idempotency VALUES(?,?,?)")
      .run(record.requestId, record.target, JSON.stringify(record));
  }

  /**
   * Register a project and its first revision. The caller has already published
   * the snapshot content, so this transaction only records what references it.
   */
  createProject(
    project: NativeProject,
    branch: NativeBranch,
    revision: NativeRevision,
    onCommit?: (db: DatabaseSync) => void,
  ): void {
    return this.transaction(() => {
      this.db.prepare("INSERT INTO native_projects VALUES(?,?,?)")
        .run(project.id, project.updatedAt, JSON.stringify(project));
      this.db.prepare("INSERT INTO native_branches VALUES(?,?,?)")
        .run(branch.id, project.id, JSON.stringify(branch));
      this.db.prepare("INSERT INTO native_revisions VALUES(?,?,?,?,?)")
        .run(revision.id, project.id, revision.createdAt, revision.contentHash, JSON.stringify(revision));
      // Optional bookkeeping is atomic with the project and its first revision.
      onCommit?.(this.db);
      this.record(project.id, branch);
    });
  }

  /**
   * Re-read the project inside the transaction, confirm the caller saw the
   * current version, and return the advanced project to store.
   *
   * The version is advanced here rather than by the caller: comparing an
   * already-incremented version against the stored one could never succeed, so
   * every write would be refused.
   */
  private advance(projectId: string, expectedVersion: number, update: Partial<NativeProject>): NativeProject {
    const current = this.project(projectId);
    if (current.version !== expectedVersion) {
      editorFailure("REVISION_CONFLICT", "工程已更新，请先同步最新版本");
    }
    return { ...current, ...update, version: current.version + 1, updatedAt: Date.now() };
  }

  /**
   * Register a new revision and advance a branch head in one transaction.
   * Either both happen or neither does, so a reader never sees a head that
   * points at a revision that was not recorded.
   */
  commitRevision(
    projectId: string,
    expectedVersion: number,
    branch: NativeBranch,
    revision: NativeRevision,
    idempotency?: IdempotencyRecord,
    onCommit?: () => void,
  ): NativeProject {
    return this.transaction(() => {
      const next = this.advance(projectId, expectedVersion, {});
      this.db.prepare("INSERT INTO native_revisions VALUES(?,?,?,?,?)")
        .run(revision.id, projectId, revision.createdAt, revision.contentHash, JSON.stringify(revision));
      this.db.prepare("UPDATE native_branches SET doc=? WHERE id=?").run(JSON.stringify(branch), branch.id);
      this.db.prepare("UPDATE native_projects SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), projectId);
      // A new edit invalidates whatever could have been redone on this branch.
      this.db.prepare("DELETE FROM native_redo WHERE branch=?").run(branch.id);
      if (idempotency) {
        this.recordIdempotency(idempotency);
      }
      onCommit?.();
      this.record(projectId, branch);
      this.beforeCommit?.();
      return next;
    });
  }

  /** Move a branch head without creating a revision, for undo and redo. */
  moveHead(
    projectId: string,
    expectedVersion: number,
    branch: NativeBranch,
    redo: readonly string[],
    update: Partial<NativeProject> = {},
  ): NativeProject {
    return this.transaction(() => {
      const next = this.advance(projectId, expectedVersion, update);
      this.db.prepare("UPDATE native_branches SET doc=? WHERE id=?").run(JSON.stringify(branch), branch.id);
      this.db.prepare("UPDATE native_projects SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), projectId);
      this.db.prepare("INSERT INTO native_redo VALUES(?,?) ON CONFLICT(branch) DO UPDATE SET doc=excluded.doc")
        .run(branch.id, JSON.stringify([...redo]));
      this.record(projectId, branch);
      this.beforeCommit?.();
      return next;
    });
  }

  /** Add a branch without changing the active one. */
  addBranch(projectId: string, expectedVersion: number, branch: NativeBranch): NativeProject {
    return this.transaction(() => {
      const next = this.advance(projectId, expectedVersion, {});
      this.db.prepare("INSERT INTO native_branches VALUES(?,?,?)").run(branch.id, projectId, JSON.stringify(branch));
      this.db.prepare("UPDATE native_projects SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), projectId);
      this.record(projectId, branch);
      this.beforeCommit?.();
      return next;
    });
  }

  view(project: NativeProject): NativeProjectView {
    const branch = this.activeBranch(project);
    return {
      project,
      branches: this.branches(project.id),
      head: this.revision(project.id, branch.head),
      canUndo: this.revision(project.id, branch.head).parent !== null,
      canRedo: this.redoStack(branch.id).length > 0,
    };
  }

  /**
   * Every snapshot blob any project's revisions reference.
   *
   * Collection works from the revision table, not from the branch heads, so a
   * revision that is only reachable through undo, redo or a forked branch is
   * still preserved. The table is the record of what exists; a branch head is
   * only where one branch currently points.
   */
  reachableSnapshotBlobs(): BlobRef[] {
    const rows = this.db.prepare("SELECT doc FROM native_revisions").all() as { doc: string }[];
    return rows.map(row => NativeRevisionSchema.parse(JSON.parse(row.doc)).blob);
  }

  /**
   * Record a snapshot this service published.
   *
   * It is persisted so a restart can still collect an orphan an interrupted
   * transaction left behind, and still knows which objects are snapshots rather
   * than a project's source material.
   */
  notePublished(hash: string): void {
    this.db.prepare("INSERT OR IGNORE INTO native_published_snapshots VALUES(?)").run(hash);
  }

  /** Every snapshot this service published, for a collector's candidates. */
  publishedSnapshots(): string[] {
    return (this.db.prepare("SELECT hash FROM native_published_snapshots").all() as { hash: string }[])
      .map(row => row.hash);
  }

  /** Every blob a single project's revisions reference. */
  reachableBlobs(project: string): BlobRef[] {
    const rows = this.db.prepare("SELECT doc FROM native_revisions WHERE project=?").all(project) as { doc: string }[];
    return rows.map(row => NativeRevisionSchema.parse(JSON.parse(row.doc)).blob);
  }
}
