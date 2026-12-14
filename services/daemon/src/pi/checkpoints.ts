import { basename, join } from "node:path";
import { rm } from "node:fs/promises";
import { z } from "zod";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BlobRefSchema, editorFailure } from "@ave/contracts";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import type { Store } from "../store.js";
import type { Scratch } from "./scratch.js";

const entry = z.strictObject({ name: z.string(), mode: z.int(), content: BlobRefSchema.optional() });
type Snapshot = z.infer<typeof entry>[];
type Row = { file: string; leaf: string; files: string };
type Paths = { cwd: string; dir: string };

/** Bind a Pi tree leaf and the virtual work directory to one revision.
 * Forking an older cut must exclude later messages and later scripts. */
export class Checkpoints {
  constructor(private readonly store: Store, private readonly cas: ContentAddressedStore) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_checkpoints(
        branch TEXT NOT NULL, revision TEXT NOT NULL REFERENCES revisions(id),
        file TEXT NOT NULL, leaf TEXT NOT NULL, files TEXT NOT NULL,
        PRIMARY KEY(branch,revision)
      ) STRICT;
    `);
  }

  private latest(branch: string) {
    return this.store.db.prepare("SELECT files FROM pi_checkpoints WHERE branch=? ORDER BY rowid DESC LIMIT 1")
      .get(branch)?.files as string | undefined;
  }

  private record(branch: string, revision: string, manager: SessionManager, files: string) {
    const file = manager.getSessionFile();
    const leaf = manager.getLeafId();
    if (file && leaf) this.store.db.prepare("INSERT OR REPLACE INTO pi_checkpoints VALUES(?,?,?,?,?)")
      .run(branch, revision, basename(file), leaf, files);
  }

  async restore(branch: string, scratch: Scratch) {
    const data = this.latest(branch);
    if (!data) return;
    const files = z.array(entry).parse(JSON.parse(data));
    for (const file of files) {
      const bytes = file.content ? await this.cas.readBytes(file.content) : undefined;
      scratch.restore(file.name, file.mode, bytes);
    }
  }

  async save(branch: string, revision: string, manager: SessionManager, scratch: Scratch) {
    const previous: Snapshot = JSON.parse(this.latest(branch) ?? "[]");
    const cached = new Map(previous.map(f => [f.content?.sha256, f.content]));
    const files: Snapshot = [];
    for await (const { name, mode, bytes } of scratch.snapshot()) {
      const content = bytes ? cached.get(sha256Bytes(bytes)) ??
        await this.cas.putBytes(bytes, "application/octet-stream") : undefined;
      files.push({ name, mode, content });
    }
    this.record(branch, revision, manager, JSON.stringify(files));
  }

  async fork(branch: string, target: string, revision: string, from: Paths, to: Paths) {
    const row = this.store.db.prepare(`
      WITH RECURSIVE lineage(id, depth) AS (
        SELECT ?, 0 UNION ALL
        SELECT json_extract(doc,'$.parent'),depth+1 FROM revisions JOIN lineage ON revisions.id=lineage.id
      )
      SELECT file,leaf,files FROM pi_checkpoints JOIN lineage ON revision=lineage.id
      WHERE branch=? ORDER BY depth LIMIT 1
    `).get(revision, branch) as Row | undefined;
    if (!row) return;
    if (row.file !== basename(row.file) || !row.file.endsWith(".jsonl"))
      editorFailure("NEEDS_RECONCILIATION", "Pi 会话路径无效");
    const manager = SessionManager.forkFrom(join(from.dir, row.file), to.cwd, to.dir);
    if (manager.getLeafId() !== row.leaf) {
      const copy = manager.getSessionFile();
      const selected = manager.createBranchedSession(row.leaf);
      if (!selected) editorFailure("NEEDS_RECONCILIATION", "找不到该版本对应的 Pi 会话");
      if (copy && selected !== copy) await rm(copy, { force: true });
    }
    this.record(target, revision, manager, row.files);
  }
}
