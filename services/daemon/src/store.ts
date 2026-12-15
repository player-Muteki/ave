import { DatabaseSync } from "node:sqlite";
import { Staging } from "./staging.js";
import { join } from "node:path";
import {
  ProjectSchema, ProjectRowSchema, ProjectSummarySchema, RevisionSchema, editorFailure, type Project,
  EventSchema, type EventListener, type StudioEvent, type ProjectSummary, type Revision,
} from "@ave/contracts";

type Row = { doc: string };
export type Workspace = ProjectSummary & {
  branches: Project["branches"];
  redo: Record<string, string[]>;
  cursor: Project["cursor"];
};

export function active(workspace: Workspace) {
  return workspace.branches.find(b => b.id === workspace.activeBranch) ?? editorFailure("INTERNAL", "工程当前分支丢失");
}

export class Store {
  readonly db: DatabaseSync;
  readonly staging: Staging;
  private readonly lease: DatabaseSync;
  private readonly listeners = new Set<EventListener>();
  private pending?: StudioEvent[];
  private publishing?: StudioEvent[];

  constructor(root: string) {
    // A separate transaction keeps the OS writer lock across commits and is
    // released by the kernel even when the daemon is killed.
    this.lease = new DatabaseSync(join(root, "writer.sqlite"));
    try {
      this.lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    } catch {
      this.lease.close();
      editorFailure("WORKER_BUSY", "已有 AVE Daemon 在管理这个工作目录");
    }
    try {
      this.db = new DatabaseSync(join(root, "ave.sqlite"));
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS workstation (
          id INTEGER PRIMARY KEY CHECK(id=1), preferred_model TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY, updated INTEGER NOT NULL, doc TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS archived_projects (
          id TEXT PRIMARY KEY REFERENCES projects(id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS revisions (
          id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
          created INTEGER NOT NULL, doc TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS by_project ON revisions(project, created DESC);
        CREATE TABLE IF NOT EXISTS self_review (
          revision TEXT PRIMARY KEY REFERENCES revisions(id),
          verdict TEXT NOT NULL CHECK(verdict IN ('watch', 'refine', 'pass'))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL
        ) STRICT;
      `);
      this.staging = new Staging(root, this.db);
    } catch (e) {
      this.lease.close();
      throw e;
    }
  }

  close() {
    this.db.close();
    this.lease.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.pending) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    const events: StudioEvent[] = [];
    this.pending = events;
    let result: T;
    try {
      result = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.pending = undefined;
    }
    // A listener can commit more events. Append these after the entire
    // current batch so every client sees the same sequence as journal replay.
    if (this.publishing) {
      for (const event of events) this.publishing.push(event);
      return result;
    }
    this.publishing = events;
    try {
      for (const event of events) {
        for (const listener of [...this.listeners]) {
          if (!this.listeners.has(listener)) continue;
          try { listener(event); } catch { this.listeners.delete(listener); }
        }
      }
    } finally {
      this.publishing = undefined;
    }
    return result;
  }

  record(input: Omit<StudioEvent, "seq" | "at">) {
    this.transaction(() => {
      const envelope = { ...input, at: Date.now() };
      const seq = Number(this.db.prepare("INSERT INTO events(doc) VALUES(?)").run(JSON.stringify(envelope)).lastInsertRowid);
      this.pending!.push(EventSchema.parse({ ...envelope, seq }));
    });
  }

  subscribe(listener: EventListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  events(afterSeq: number, limit = 256) {
    const rows = this.db.prepare("SELECT seq,doc FROM events WHERE seq>? ORDER BY seq LIMIT ?")
      .all(afterSeq, Math.min(512, Math.max(1, limit))) as (Row & { seq: number })[];
    return rows.map(r => EventSchema.parse({ ...JSON.parse(r.doc), seq: r.seq }));
  }

  latest() {
    return Number(this.db.prepare("SELECT IFNULL(MAX(seq),0) AS seq FROM events").get()!.seq);
  }

  get preferredModel() {
    const value = this.db.prepare("SELECT preferred_model FROM workstation WHERE id=1").get()?.preferred_model;
    return typeof value === "string" ? value : null;
  }

  set preferredModel(value: string | null) {
    this.db.prepare("INSERT INTO workstation(id, preferred_model) VALUES(1,?) " +
      "ON CONFLICT(id) DO UPDATE SET preferred_model=excluded.preferred_model").run(value);
  }

  // Shutdown decisions cover every project, even if the UI has paged it out.
  activity() {
    const row = this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued')) AS jobs,
             (SELECT COUNT(*) FROM jobs WHERE status='waiting') AS approvals,
             (SELECT COUNT(*) FROM turns WHERE status IN ('running','queued','waiting')) AS turns
    `).get()!;
    return { jobs: Number(row.jobs), approvals: Number(row.approvals), turns: Number(row.turns) };
  }

  listProjects(offset = 0, limit = 100) {
    const rows = this.db.prepare("SELECT doc FROM projects WHERE id NOT IN (SELECT id FROM archived_projects) ORDER BY updated DESC, id LIMIT ? OFFSET ?")
      .all(limit, offset) as Row[];
    const latest = this.db.prepare("SELECT status FROM turns WHERE project=? AND branch=? ORDER BY rowid DESC LIMIT 1");
    const counts = this.db.prepare(`
      SELECT json_extract(doc,'$.branch') branch, SUM(status='waiting') waiting,
          SUM(status='running') running, SUM(status='queued') queued
      FROM jobs WHERE project=? AND status IN ('waiting','running','queued') GROUP BY branch
    `);
    return rows.map(({ doc }) => {
      const w = JSON.parse(doc) as Workspace;
      const jobs = new Map(counts.all(w.id).map(row => [row.branch, row]));
      const activity = w.branches.map(({ id }) => ({
        branch: id, turn: latest.get(w.id, id)?.status ?? null,
        waiting: 0, running: 0, queued: 0, ...jobs.get(id),
      }));
      return ProjectRowSchema.parse({ ...ProjectSummarySchema.strip().parse(w), activity });
    });
  }

  workspace(id: string, version?: number): Workspace {
    const row = this.db.prepare("SELECT doc FROM projects WHERE id=? AND id NOT IN (SELECT id FROM archived_projects)").get(id) as Row | undefined;
    if (!row) editorFailure("PROJECT_NOT_FOUND", "工程不存在");
    const data = JSON.parse(row.doc) as Workspace;
    if (version !== undefined && data.version !== version) editorFailure("REVISION_CONFLICT", "工程已更新，请先同步最新版本");
    return data;
  }

  revision(id: string, project: string): Revision {
    const row = this.db.prepare("SELECT doc FROM revisions WHERE id=? AND project=?").get(id, project) as Row | undefined;
    if (!row) editorFailure("NOT_FOUND", "找不到这个工程版本");
    return RevisionSchema.parse(JSON.parse(row.doc));
  }

  selfReview(revision: string): Project["selfReview"] {
    const row = this.db.prepare("SELECT verdict FROM self_review WHERE revision=?").get(revision);
    return (row?.verdict ?? null) as Project["selfReview"];
  }

  setReview(revision: string, verdict: NonNullable<Project["selfReview"]>) {
    this.db.prepare("INSERT INTO self_review VALUES(?,?) ON CONFLICT(revision) DO UPDATE SET verdict=excluded.verdict")
      .run(revision, verdict);
  }

  view(workspace: Workspace): Project {
    const { redo, ...fields } = workspace;
    const branch = active(workspace);
    const revision = this.revision(branch.head, workspace.id);
    const captionCount = revision.annotations.filter(a => a.key.startsWith("caption/")).length;
    return ProjectSchema.parse({
      ...(captionCount ? { captionCount } : {}),
      ...fields, revision: revision.id, timeline: revision.timeline, changes: revision.changes,
      selfReview: this.selfReview(revision.id),
      assets: revision.assets, canUndo: !!revision.parent, canRedo: !!redo[branch.id]?.length,
    });
  }

  assertIdleBranch(project: string, branch: string) {
    if (this.db.prepare("SELECT 1 FROM jobs WHERE project=? AND json_extract(doc,'$.branch')=? AND status IN ('running','queued','waiting')").get(project, branch) ||
        this.db.prepare("SELECT 1 FROM turns WHERE project=? AND branch=? AND status IN ('running','queued','waiting')").get(project, branch))
      editorFailure("WORKER_BUSY", "请先结束对话中的任务和审批");
  }

  archive(id: string, version: number) {
    return this.transaction(() => {
      const w = this.workspace(id, version);
      if (this.db.prepare("SELECT 1 FROM jobs WHERE project=? AND status IN ('running','queued','waiting')").get(id) ||
          this.db.prepare("SELECT 1 FROM turns WHERE project=? AND status IN ('running','queued','waiting')").get(id))
        editorFailure("WORKER_BUSY", "请先结束项目中的任务和审批");
      this.db.prepare("INSERT INTO archived_projects VALUES(?)").run(id);
      this.record({ kind: "project", project: id, ref: active(w).head, branch: w.activeBranch });
      return null;
    });
  }

  metadata(id: string, version: number, update: Pick<Partial<Workspace>, "cursor" | "notify" | "name">) {
    return this.transaction(() => {
      const w = this.workspace(id, version);
      if (update.name) w.name = update.name;
      if (update.notify !== undefined) w.notify = update.notify;
      if (update.cursor) w.cursor = update.cursor;
      this.db.prepare("UPDATE projects SET doc=? WHERE id=?").run(JSON.stringify(w), id);
      this.record({ kind: "project", project: id, ref: active(w).head, branch: w.activeBranch });
      return this.view(w);
    });
  }

  save(workspace: Workspace, revision?: Revision, review?: Project["selfReview"]): Project {
    return this.transaction(() => {
      if (workspace.version === 1) {
        this.db.prepare("INSERT INTO projects VALUES(?,?,?)")
          .run(workspace.id, workspace.updatedAt, JSON.stringify(workspace));
      } else {
        this.workspace(workspace.id, workspace.version - 1);
        this.db.prepare("UPDATE projects SET updated=?, doc=? WHERE id=?")
          .run(workspace.updatedAt, JSON.stringify(workspace), workspace.id);
      }
      if (revision) {
        this.db.prepare("INSERT INTO revisions VALUES(?,?,?,?)")
          .run(revision.id, workspace.id, revision.createdAt, JSON.stringify(revision));
        if (revision.timeline.frames) {
          const parent = revision.parent && this.revision(revision.parent, workspace.id);
          let status = review;
          if (parent && revision.renderHash && parent.renderHash === revision.renderHash) {
            const inherited = this.selfReview(parent.id);
            status = inherited === "pass" ? null : inherited;
          }
          if (status) this.setReview(revision.id, status);
        }
      }
      this.record({ kind: "project", project: workspace.id, ref: active(workspace).head, branch: workspace.activeBranch });
      return this.view(workspace);
    });
  }
}
