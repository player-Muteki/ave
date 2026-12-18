import { editorFailure, type Input, type Revision } from "@ave/contracts";
import type { Store } from "./store.js";
import type { Versions } from "./versions.js";

type Panel = Input<"version.panel">;
type Write = Input<"version.draft">;
const conflict = () => editorFailure("REVISION_CONFLICT", "剪辑版本已改变，请重新打开视频");

// The panel keeps its editable composition alongside the playable immutable revision.
// Never key a video by its display name or by an ephemeral renderer URL.
export class ManualVersions {
  constructor(private store: Store, private graph: Versions) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS manual_versions(
        id TEXT PRIMARY KEY REFERENCES video_nodes(id), project TEXT NOT NULL,
        branch TEXT NOT NULL, base TEXT NOT NULL, document TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS manual_history ON manual_versions(project,branch,base);
      CREATE TABLE IF NOT EXISTS manual_drafts(
        project TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL,
        parent TEXT NOT NULL, document TEXT NOT NULL, PRIMARY KEY(project,branch,base)
      ) STRICT;
    `);
  }

  private get db() { return this.store.db; }

  resolve(p: Panel) {
    const w = this.store.workspace(p.project);
    if (w.activeBranch !== p.branch) return conflict();
    let base: string | undefined;
    if ("asset" in p.source) {
      const { revision, asset } = p.source;
      const a = this.store.revision(revision, p.project).assets.find(a => a.id === asset);
      if (a?.info.video) base = this.graph.source(p.project, a.source.sha256, a.name);
      if (!base && a?.info.video && this.graph.bases(p.project, revision).length) base = revision;
    } else {
      const job = this.db.prepare("SELECT doc FROM jobs WHERE project=? AND id=? AND status='succeeded'")
        .get(p.project, p.source.job);
      const j = job && JSON.parse(String(job.doc));
      if (j && ["preview","export"].includes(j.input.kind) && j.result?.qa?.video) base = j.revision;
    }
    if (!base || !this.graph.bases(p.project, base).length)
      editorFailure("WORKFLOW_STATE", "未找到对应的项目视频版本");
    const key = [p.project, p.branch, base];
    const last = this.db.prepare("SELECT id FROM manual_versions WHERE project=? AND branch=? AND base=? ORDER BY rowid DESC LIMIT 1").get(...key);
    return { base, key, latest: last ? String(last.id) : null };
  }

  read(p: Panel) {
    const { base, key, latest } = this.resolve(p);
    const offset = p.offset ?? 0;
    const rows = this.db.prepare("SELECT id,document FROM manual_versions WHERE project=? AND branch=? AND base=? ORDER BY rowid DESC LIMIT 3 OFFSET ?")
      .all(...key, offset);
    const draft = this.db.prepare("SELECT document FROM manual_drafts WHERE project=? AND branch=? AND base=?").get(...key);
    const parents = this.graph.bases(p.project, base);
    return { base, latest, number: this.graph.node(p.project, parents[0]).number,
      draft: draft ? String(draft.document) : null,
      history: rows.slice(0,2).map(row => ({ id: String(row.id), document: String(row.document),
        number: this.graph.node(p.project, String(row.id)).number })),
      next: rows.length > 2 ? offset + 2 : null };
  }

  validate(p: Write) {
    const context = this.resolve(p);
    if (p.expected !== context.latest) return conflict();
    if (p.parent !== context.base && !this.db.prepare("SELECT 1 FROM manual_versions WHERE project=? AND branch=? AND base=? AND id=?")
      .get(...context.key, p.parent)) return conflict();
    const doc = JSON.parse(p.document);
    if (!Array.isArray(doc?.parts) || !doc.parts.length || !Number.isFinite(doc.duration) || doc.duration <= 0)
      editorFailure("INVALID_ARGUMENT", "剪辑快照无效");
    return context;
  }

  draft(p: Write) {
    const { key } = this.validate(p);
    const selected = JSON.parse(p.document).selected;
    if (selected === key[2] || (selected && this.db.prepare("SELECT 1 FROM manual_versions WHERE project=? AND branch=? AND base=? AND id=?")
      .get(...key, selected))) {
      this.db.prepare("DELETE FROM manual_drafts WHERE project=? AND branch=? AND base=?").run(...key);
      return null;
    }
    this.db.prepare("INSERT OR REPLACE INTO manual_drafts VALUES(?,?,?,?,?)").run(...key, p.parent, p.document);
    return null;
  }

  publish(p: Input<"version.capture">, r: Revision) {
    const { key } = this.validate(p);
    const parents = this.graph.bases(p.project, p.parent);
    this.graph.insert(p.project, r);
    this.graph.add(p.project, r, parents, parents.length > 1 ? "merge" : "edit", p.label, p.branch);
    this.db.prepare("INSERT INTO manual_versions VALUES(?,?,?,?,?)").run(r.id, ...key, p.document);
    this.db.prepare("DELETE FROM manual_drafts WHERE project=? AND branch=? AND base=?").run(...key);
    return this.graph.node(p.project, r.id);
  }
}
