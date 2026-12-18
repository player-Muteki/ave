import { randomUUID } from "node:crypto";
import { approvedDelivery, editorFailure, ReviewSchema, type BlobRef, type Input, type Target } from "@ave/contracts";
import { readFile } from "node:fs/promises";
import { maxDocument } from "./cut.js";
import { sha256Bytes, sha256File, type ContentAddressedStore } from "@ave/cas";
import type { Store } from "./store.js";
import type { Studio } from "./studio.js";
import type { Actor } from "./devices.js";
import { mediaType } from "./media.js";
import { Serial } from "./serial.js";

type Declaration = Input<"upload.begin">;
type Pending = { id: string; pos: number; doc: string };
const ttl = 24 * 3600 * 1000;

export class BinaryReply<T> {
  constructor(readonly value: T, readonly body: Uint8Array) {}
}

export class Transfers {
  private readonly writers = new Serial();
  private readonly cleaning = new Set<Promise<void>>();
  private deadline?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly studio: Studio, private readonly store: Store, private readonly cas: ContentAddressedStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS uploads(
      id TEXT PRIMARY KEY, device TEXT NOT NULL, expires INTEGER NOT NULL, pos INTEGER NOT NULL, doc TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_expiry ON uploads(expires);
    CREATE TABLE IF NOT EXISTS upload_receipts(
      id TEXT PRIMARY KEY, device TEXT NOT NULL, project TEXT NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS receipts_by_expiry ON upload_receipts(expires);`);
  }

  private find(device: string, id: string) {
    const row = this.store.db.prepare("SELECT id,pos,doc FROM uploads WHERE id=? AND device=? AND expires>?")
      .get(id, device, Date.now()) as Pending | undefined;
    if (!row) editorFailure("NOT_FOUND", "上传任务不存在或已过期");
    return { ...row, spec: JSON.parse(row.doc) as Declaration };
  }

  async begin(device: string, { resume, ...input }: Declaration) {
    // A new connection can arrive before the previous connection's last chunk is durable.
    if (resume) return this.writers.run(resume, async () => {
      this.store.workspace(input.project, input.version);
      const pending = this.find(device, resume);
      if (pending.doc !== JSON.stringify(input)) editorFailure("IDEMPOTENCY_CONFLICT", "续传参数与原任务不一致");
      return { upload: pending.id, offset: pending.pos };
    });
    this.store.workspace(input.project, input.version);
    const count = this.store.db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE device=? AND expires>?")
      .get(device, Date.now())!.n;
    if (Number(count) >= 16) editorFailure("RESOURCE_EXHAUSTED", "未完成上传过多，请先清理");
    const upload = randomUUID();
    this.store.db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?)")
      .run(upload, device, Date.now() + ttl, 0, JSON.stringify(input));
    this.armDeadline();
    return { upload, offset: 0 };
  }

  chunk(device: string, p: Input<"upload.chunk">, body: Uint8Array) {
    return this.writers.run(p.upload, async () => {
      const { pos, spec } = this.find(device, p.upload);
      if (p.offset !== pos || !body.length || p.offset + body.length > spec.bytes)
        editorFailure("RANGE_NOT_SATISFIABLE", "分块偏移或大小错误");
      if (sha256Bytes(body) !== p.sha256) editorFailure("ARTIFACT_HASH_MISMATCH", "分块校验失败");
      await this.cas.writeUploadChunk(p.upload, BigInt(p.offset), body);
      const offset = pos + body.length;
      const updated = this.store.db.prepare("UPDATE uploads SET pos=?,expires=? WHERE id=? AND expires>0")
        .run(offset, Date.now() + ttl, p.upload);
      if (!updated.changes) editorFailure("NOT_FOUND", "上传任务已失效");
      return { upload: p.upload, offset };
    });
  }

  finish(device: string, p: Input<"upload.finish">) {
    return this.writers.run(p.upload, async () => {
      const prior = this.store.db.prepare("SELECT project,sha256 FROM upload_receipts WHERE id=? AND device=? AND expires>?")
        .get(p.upload, device, Date.now());
      if (prior) {
        if (prior.sha256 !== p.sha256) editorFailure("IDEMPOTENCY_CONFLICT", "上传回执与素材哈希不符");
        // Return the live project so a delayed acknowledgement cannot rewind the UI.
        return this.studio.project(String(prior.project));
      }
      const { pos, spec } = this.find(device, p.upload);
      if (pos !== spec.bytes) editorFailure("ARTIFACT_HASH_MISMATCH", "素材尚未传输完整");
      this.store.workspace(spec.project, spec.version);
      const ref = await this.cas.commitUpload(p.upload, p.sha256, String(pos), mediaType(spec.name));
      const project = await this.studio.addAsset(spec.project, spec.version, spec.name, spec.place, async () => {
        this.find(device, p.upload);
        return ref;
      }, () => {
        // Check for revocation again after probing and the FilmCraft import.
        this.find(device, p.upload);
        this.store.db.prepare("INSERT INTO upload_receipts VALUES(?,?,?,?,?)")
          .run(p.upload, device, spec.project, p.sha256, Date.now() + ttl);
        this.store.db.prepare("UPDATE uploads SET expires=0 WHERE id=?").run(p.upload);
      });
      await this.remove(p.upload).catch(() => this.clean());
      this.armDeadline();
      return project;
    });
  }

  capture(device: string, p: Input<"version.capture">) {
    if (!p.media) return this.studio.capture(p);
    const { upload, sha256 } = p.media;
    return this.writers.run(upload, async () => {
      const { pos, spec } = this.find(device, upload);
      if (spec.project !== p.project || spec.version !== p.version || pos !== spec.bytes || spec.name !== "timeline.webm")
        editorFailure("INVALID_ARGUMENT", "暂存媒体与项目不匹配");
      try {
        const blob = await this.cas.commitUpload(upload, sha256, String(pos), "video/webm");
        return await this.studio.capture(p, blob, () => { this.find(device, upload); });
      } finally { await this.remove(upload); }
    });
  }

  saveCut(device: string, p: Input<"cut.save">) {
    const receipt = p.document;
    if (!receipt) return this.studio.saveCut(p);
    return this.writers.run(receipt.upload, async () => {
      const { pos, spec } = this.find(device, receipt.upload);
      try {
        if (spec.version !== p.version || spec.project !== p.project || pos !== spec.bytes || pos > maxDocument)
          editorFailure("REVISION_CONFLICT", "精剪副本与当前工程不一致");
        const bytes = await readFile(this.cas.temporaryUploadPath(receipt.upload));
        if (sha256Bytes(bytes) !== receipt.sha256) editorFailure("ARTIFACT_HASH_MISMATCH", "精剪工作副本校验失败");
        return await this.studio.saveCut(p, bytes);
      } finally { await this.remove(receipt.upload); }
    });
  }

  voice(device: string, p: Input<"voice.transcribe">) {
    return this.writers.run(p.upload, async () => {
      const { pos, spec } = this.find(device, p.upload);
      try {
        const path = this.cas.temporaryUploadPath(p.upload);
        if (!pos || pos !== spec.bytes || pos > 32 * 1024 * 1024 || await sha256File(path) !== p.sha256)
          editorFailure("ARTIFACT_HASH_MISMATCH", "语音数据大小或校验值不符");
        return await this.studio.workers.voice(path, AbortSignal.timeout(110_000));
      } finally { await this.remove(p.upload); }
    });
  }

  abort(device: string, id: string) {
    return this.writers.run(id, async () => {
      this.find(device, id);
      await this.remove(id);
      return null;
    });
  }

  private async remove(id: string) {
    await this.cas.removeTemporaryUpload(id);
    this.store.db.prepare("DELETE FROM uploads WHERE id=?").run(id);
  }

  revoke(device: string) {
    // Invalidate immediately, then wait for any in-flight disk write before unlinking.
    this.store.db.prepare("UPDATE uploads SET expires=0 WHERE device=?").run(device);
    this.store.db.prepare("DELETE FROM upload_receipts WHERE device=?").run(device);
    this.clean();
  }

  private armDeadline(retry = false) {
    clearTimeout(this.deadline);
    if (this.closed) return;
    const next = this.store.db.prepare(`SELECT expires FROM uploads UNION ALL
      SELECT expires FROM upload_receipts ORDER BY expires LIMIT 1`).get();
    if (!next) return;
    const delay = Math.min(2_147_483_647, Math.max(retry ? 60_000 : 1, Number(next.expires) - Date.now()));
    this.deadline = setTimeout(() => this.clean(), delay).unref();
  }

  private clean() {
    const work = this.clearExpired().catch(() => this.armDeadline(true));
    this.cleaning.add(work);
    void work.finally(() => this.cleaning.delete(work));
  }

  async clearExpired() {
    this.store.db.prepare("DELETE FROM upload_receipts WHERE expires<=?").run(Date.now());
    const expired = this.store.db.prepare("SELECT id FROM uploads WHERE expires<=?").all(Date.now());
    await Promise.all(expired.map(({ id }) => this.writers.run(String(id), async () => {
      // A chunk may have renewed its lease while this removal waited in line.
      if (this.store.db.prepare("SELECT id FROM uploads WHERE id=? AND expires<=?").get(id, Date.now()))
        await this.remove(String(id));
    })));
    this.armDeadline();
  }

  async drain() {
    await Promise.all(this.cleaning);
    await this.writers.drain();
  }

  close() {
    this.closed = true;
    clearTimeout(this.deadline);
    return this.drain();
  }

  private resolve(actor: Actor, target: Target): BlobRef {
    if (target.kind === "cut") {
      if (actor.role !== "owner") editorFailure("PERMISSION_DENIED", "只有工作站可读取精剪副本");
      return this.studio.cut.blob(target.id);
    }
    if (target.kind === "review") {
      const row = this.store.db.prepare("SELECT doc FROM reviews WHERE id=?").get(target.id);
      if (!row) editorFailure("NOT_FOUND", "回看记录不存在");
      return ReviewSchema.parse(JSON.parse(String(row.doc))).thumbnail;
    }
    if (target.kind === "source") {
      if (actor.role !== "owner") editorFailure("PERMISSION_DENIED", "请在手机端查看原片代理");
      const rev = this.store.revision(target.revision, target.project);
      const asset = rev.assets.find(item => item.id === target.asset);
      if (!asset) editorFailure("ASSET_NOT_FOUND", "该版本没有此素材");
      return target.rendition === "edit" && asset.editSource ? asset.editSource : asset.source;
    }
    const job = this.studio.job(target.id);
    if (job.input.kind === "worker" && actor.role !== "owner")
      editorFailure("PERMISSION_DENIED", "请在工作站读取模型中间产物");
    if (job.input.kind === "document" && job.input.command.id === "file.exportSelectionProject" && actor.role !== "owner")
      editorFailure("PERMISSION_DENIED", "只有工作站可下载工程副本");
    if ((job.input.kind === "export" || job.input.kind === "document") && actor.role === "viewer")
      editorFailure("PERMISSION_DENIED", "没有下载交付文件的权限");
    if (target.part || job.input.kind === "export" || job.input.kind === "document") return approvedDelivery(job, target.part);
    if (job.status !== "succeeded" || !job.result)
      editorFailure("WORKFLOW_STATE", "还没有可下载的产物");
    return job.result.blob;
  }

  async read(actor: Actor, { target, offset, length }: Input<"download.chunk">) {
    const blob = this.resolve(actor, target);
    const bytes = await this.cas.readChunk(blob, BigInt(offset), BigInt(length));
    return new BinaryReply({ offset, blob, length: bytes.length, sha256: sha256Bytes(bytes) }, bytes);
  }
}
