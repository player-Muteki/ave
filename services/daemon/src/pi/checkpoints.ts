import { basename, join } from "node:path";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BlobRefSchema, editorFailure } from "@ave/contracts/native";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import type { Store } from "../store.js";
import type { Scratch } from "./scratch.js";

const entry = z.strictObject({ name: z.string(), mode: z.int(), content: BlobRefSchema.optional() });
type Snapshot = z.infer<typeof entry>[];
type Row = { file: string; leaf: string; files: string };
type Paths = { cwd: string; dir: string };
export type NativeCheckpointIdentity = {
  readonly projectId: string;
  readonly candidateId: string;
  readonly head: string;
};
export type NativeRecovery = {
  readonly manager: SessionManager;
  readonly status: "restored" | "rebuilt";
  readonly head: string;
  readonly reason?: string;
};

/** Revision-bound Pi checkpoints for native candidates only. */
export class NativeCheckpoints {
  constructor(private readonly store: Store, private readonly cas: ContentAddressedStore) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS native_pi_checkpoints(
        project TEXT NOT NULL REFERENCES native_projects(id),
        candidate TEXT NOT NULL REFERENCES native_candidates(id),
        revision TEXT NOT NULL,
        file TEXT NOT NULL, leaf TEXT NOT NULL, files TEXT NOT NULL,
        PRIMARY KEY(project,candidate,revision)
      ) STRICT;
    `);
  }

  private row(identity: NativeCheckpointIdentity): Row | undefined {
    return this.store.db.prepare(`SELECT file,leaf,files FROM native_pi_checkpoints
      WHERE project=? AND candidate=? AND revision=?`)
      .get(identity.projectId, identity.candidateId, identity.head) as Row | undefined;
  }

  private rebuilt(identity: NativeCheckpointIdentity, paths: Paths, reason: string): NativeRecovery {
    return { manager: SessionManager.create(paths.cwd, paths.dir), status: "rebuilt", head: identity.head, reason };
  }

  /** Restore only an exact project/candidate/head match. */
  async restore(identity: NativeCheckpointIdentity, scratch: Scratch, paths: Paths): Promise<NativeRecovery> {
    const row = this.row(identity);
    if (!row) return this.rebuilt(identity, paths, "checkpoint-missing");
    if (row.file !== basename(row.file) || !row.file.endsWith(".jsonl") || !row.leaf) {
      editorFailure("NEEDS_RECONCILIATION", "原生 Pi 检查点路径或叶子无效");
    }
    const file = join(paths.dir, row.file);
    try {
      if (!(await stat(file)).isFile()) return this.rebuilt(identity, paths, "checkpoint-file-missing");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.rebuilt(identity, paths, "checkpoint-file-missing");
      }
      throw error;
    }
    const manager = SessionManager.open(file, paths.dir, paths.cwd);
    if (!manager.getEntry(row.leaf)) return this.rebuilt(identity, paths, "checkpoint-leaf-missing");
    if (manager.getLeafId() !== row.leaf) manager.createBranchedSession(row.leaf);
    if (manager.getLeafId() !== row.leaf) {
      editorFailure("NEEDS_RECONCILIATION", "无法恢复原生 Pi 检查点的精确会话叶子");
    }
    const files = z.array(entry).parse(JSON.parse(row.files));
    for (const file of files) {
      const bytes = file.content ? await this.cas.readBytes(file.content) : undefined;
      scratch.restore(file.name, file.mode, bytes);
    }
    return { manager, status: "restored", head: identity.head };
  }

  async save(identity: NativeCheckpointIdentity, manager: SessionManager, scratch: Scratch): Promise<void> {
    const file = manager.getSessionFile();
    const leaf = manager.getLeafId();
    if (!file || !leaf) return;
    const previous = this.row(identity);
    const cached = new Map((z.array(entry).parse(JSON.parse(previous?.files ?? "[]")))
      .map(file => [file.content?.sha256, file.content]));
    const files: Snapshot = [];
    for await (const { name, mode, bytes } of scratch.snapshot()) {
      const content = bytes ? cached.get(sha256Bytes(bytes)) ??
        await this.cas.putBytes(bytes, "application/octet-stream") : undefined;
      files.push({ name, mode, content });
    }
    this.store.db.prepare(`INSERT OR REPLACE INTO native_pi_checkpoints
      (project,candidate,revision,file,leaf,files) VALUES(?,?,?,?,?,?)`)
      .run(identity.projectId, identity.candidateId, identity.head,
        basename(file), leaf, JSON.stringify(files));
  }
}
