import { editorFailure, isStill, type Revision, type VideoVersion } from "@ave/contracts";
import { active, type Store, type Workspace } from "./store.js";

// A node points at an immutable editor snapshot. Undo revisions are never enumerated as versions.
export class Versions {
  private get db() { return this.store.db; }

  constructor(private store: Store) {
    this.store.transaction(() => {
      const upgrade = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='video_nodes'").get();
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS video_nodes(
          id TEXT PRIMARY KEY REFERENCES revisions(id), project TEXT NOT NULL, series TEXT NOT NULL,
          number INTEGER NOT NULL, source TEXT, doc TEXT NOT NULL, UNIQUE(project,series,number)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS video_listing ON video_nodes(project);
        CREATE INDEX IF NOT EXISTS video_sources ON video_nodes(project,source);
        CREATE TABLE IF NOT EXISTS video_bases(
          revision TEXT PRIMARY KEY REFERENCES revisions(id), parents TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS video_drafts(
          branch TEXT NOT NULL, parents TEXT NOT NULL, head TEXT NOT NULL REFERENCES revisions(id),
          redo TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(branch,parents)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS video_backfill(
          project TEXT NOT NULL, sha TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
          PRIMARY KEY(project,sha,name)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS video_files(
          project TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(project,fingerprint)
        ) STRICT;
      `);
      // Upgrade only pre-graph snapshots. Preserve every existing revision and branch ID.
      if (upgrade) {
        for (const row of this.db.prepare("SELECT project,doc FROM revisions ORDER BY rowid").iterate()) {
          const r: Revision = JSON.parse(String(row.doc));
          const project = String(row.project);
          for (const a of r.assets) {
            if (a.info.video && !isStill(a))
              this.db.prepare("INSERT OR IGNORE INTO video_backfill VALUES(?,?,?,?)")
                .run(project, a.source.sha256, a.name, JSON.stringify(a.source));
          }
          if (!r.timeline.frames) continue;
          const parents = r.parent ? this.bases(project, r.parent) : [];
          const a = r.assets[0];
          const original = !parents.length && r.assets.length === 1 && a?.info.video && !isStill(a);
          this.add(project, r, parents, original ? "original" : "legacy", original ? a.name : r.label, null);
        }
      }
    });
  }

  missingOriginals() {
    return this.db.prepare("SELECT * FROM video_backfill WHERE project NOT IN (SELECT id FROM archived_projects)")
      .all().map(row => ({ id: String(row.project), name: String(row.name),
        source: JSON.parse(String(row.source)) as Revision["assets"][number]["source"] }));
  }

  migrated(id: string, sha: string, name: string) {
    this.db.prepare("DELETE FROM video_backfill WHERE project=? AND sha=? AND name=?").run(id, sha, name);
  }

  node(project: string, id: string): VideoVersion {
    const row = this.db.prepare("SELECT doc FROM video_nodes WHERE project=? AND id=?").get(project, id);
    if (!row) editorFailure("INVALID_ARGUMENT", "找不到本项目的视频版本");
    return JSON.parse(String(row.doc));
  }

  source(project: string, sha: string, name: string) {
    const row = this.db.prepare("SELECT id FROM video_nodes WHERE project=? AND source=? AND json_extract(doc,'$.label')=?")
      .get(project, sha, name);
    return row && String(row.id);
  }

  output(project: string, sha: string) {
    return !!this.db.prepare("SELECT 1 FROM jobs WHERE project=? AND json_extract(doc,'$.result.blob.sha256')=?")
      .get(project, sha);
  }

  seen(project: string, fingerprint: string) {
    return !!this.db.prepare("SELECT 1 FROM video_files WHERE project=? AND fingerprint=?").get(project, fingerprint);
  }

  remember(project: string, fingerprint: string) {
    this.db.prepare("INSERT OR IGNORE INTO video_files VALUES(?,?)").run(project, fingerprint);
  }

  bases(project: string, revision: string): string[] {
    if (this.db.prepare("SELECT 1 FROM video_nodes WHERE project=? AND id=?").get(project, revision)) return [revision];
    const row = this.db.prepare("SELECT parents FROM video_bases WHERE revision=?").get(revision);
    return row ? JSON.parse(String(row.parents)) : [];
  }

  tag(revision: Revision, parents: string[]) {
    this.db.prepare("INSERT INTO video_bases VALUES(?,?)").run(revision.id, JSON.stringify(parents));
  }

  insert(project: string, r: Revision) {
    this.db.prepare("INSERT INTO revisions VALUES(?,?,?,?)").run(r.id, project, r.createdAt, JSON.stringify(r));
  }

  add(project: string, r: Revision, parents: string[], kind: VideoVersion["kind"], label: string, branch: string | null) {
    const inputs = parents.map(id => this.node(project, id));
    const series = inputs.length === 1 ? inputs[0].series : r.id;
    const number = Number(this.db.prepare("SELECT coalesce(max(number),0)+1 AS n FROM video_nodes WHERE project=? AND series=?")
      .get(project, series)!.n);
    const node: VideoVersion = { id: r.id, parents, series, number, label, kind, branch,
      createdAt: kind === "legacy" || kind === "original" ? r.createdAt : Date.now() };
    this.db.prepare("INSERT INTO video_nodes VALUES(?,?,?,?,?,?)")
      .run(r.id, project, series, number, kind === "original" ? r.assets[0].source.sha256 : null, JSON.stringify(node));
  }

  list(w: Workspace, offset: number) {
    const { id: branch, head: revision } = active(w);
    const parents = this.bases(w.id, revision);
    const rows = this.db.prepare("SELECT doc FROM video_nodes WHERE project=? ORDER BY rowid LIMIT 51 OFFSET ?")
      .all(w.id, offset);
    const drafts = this.db.prepare("SELECT parents FROM video_drafts WHERE branch=?").all(branch)
      .map(row => JSON.parse(String(row.parents)) as string[]);
    return { branch, revision, parents, dirty: parents[0] !== revision && parents.length > 0, drafts,
      nodes: rows.slice(0,50).map(row => JSON.parse(String(row.doc)) as VideoVersion),
      next: rows.length > 50 ? offset + 50 : null };
  }

  parked(branch: string, parents: string[]) {
    return this.db.prepare("SELECT * FROM video_drafts WHERE branch=? AND parents=?").get(branch, JSON.stringify(parents));
  }

  switch(w: Workspace, parents: string[], target: Revision) {
    const b = active(w);
    const old = this.bases(w.id, b.head);
    if (old.length && (old[0] !== b.head || w.redo[b.id]?.length))
      this.db.prepare("INSERT OR REPLACE INTO video_drafts VALUES(?,?,?,?,?)")
        .run(b.id, JSON.stringify(old), b.head, JSON.stringify(w.redo[b.id] ?? []), JSON.stringify(w.cursor));
    const saved = this.parked(b.id, parents);
    b.head = target.id;
    w.cursor = saved ? JSON.parse(String(saved.cursor)) : target.cursor ?? { frame: 0, selection: [] };
    w.redo[b.id] = saved ? JSON.parse(String(saved.redo)) : [];
    this.db.prepare("DELETE FROM video_drafts WHERE branch=? AND parents=?").run(b.id, JSON.stringify(parents));
  }
}
