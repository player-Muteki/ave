/**
 * Native chunked media upload.
 *
 * A native project references media by content hash, so an upload is only
 * useful once every byte has landed in the content-addressed store and the
 * store has verified them. Until then the bytes are temporary: they live in
 * the CAS staging area under a server-generated upload id, never under a name
 * the client chose. The declared file name is a display label and a MIME hint
 * only — it is never opened as a path, and a name that looks like one is
 * refused outright.
 *
 * Every row is bound to the device and role that created it, so one device
 * cannot read, resume, finish or abort another device's upload. Writes to one
 * upload are serialised through the scheduler; independent uploads never wait
 * for each other. A lease slides for 24 hours on every chunk, and a device is
 * bounded to a small number of active uploads so an abandoned phone cannot
 * fill the disk.
 *
 * Finishing is idempotent. The committed bytes are registered as native media
 * (verified and probed), and the resulting asset is stored in a receipt before
 * the temporary upload is removed. A retry of the same finish returns the
 * stored asset; the same upload finished with a different hash or asset id is
 * a conflict, not a second registration. Revocation invalidates a device's
 * rows synchronously and unlinks temporary files only after any in-flight
 * write to them has finished; committed CAS objects are never touched.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import { editorFailure, NativeMediaAssetSchema } from "@ave/contracts";
import { mediaType } from "../media.js";
import { registerStoredMedia, type NativeAsset } from "./media-entry.js";
import type { Scheduler } from "./scheduler.js";
import { rejectLegacyProjectName } from "./input.js";

type Actor = { device: string; role: string };

/** A lease slides this far on every chunk; receipts live this long too. */
const ttl = 24 * 3600 * 1000;
/** At most this many unfinished uploads per device. */
const maxActiveUploads = 16;

/**
 * A display name and MIME hint only. Path separators and control characters
 * are refused because the daemon must never treat a client string as a path.
 */
const NameSchema = z.string().trim().min(1).max(255)
  .regex(/^[^\/\\\u0000-\u001f]+$/, "文件名不能包含路径或控制字符");

const DeclarationSchema = z.strictObject({
  name: NameSchema,
  bytes: z.int().positive().max(2 ** 43),
  mediaType: z.string().min(1).max(128).optional(),
});
type Declaration = z.infer<typeof DeclarationSchema>;

const BeginSchema = DeclarationSchema.extend({ resume: z.uuid().optional() });
const ChunkSchema = z.strictObject({
  upload: z.uuid(),
  offset: z.int().nonnegative().max(2 ** 43),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const FinishSchema = z.strictObject({
  upload: z.uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  assetId: z.string().min(1).max(128),
});
const AbortSchema = z.strictObject({ upload: z.uuid() });

/** Receipt read-back enforces exactly the asset schema exposed to clients. */
const StoredAssetSchema = NativeMediaAssetSchema;

/** Client input is refused with a sanitized error, never a schema dump. */
function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) editorFailure("INVALID_ARGUMENT", "上传参数无效");
  return result.data;
}

export class NativeMediaUploads {
  private readonly cleaning = new Set<Promise<void>>();
  private deadline?: NodeJS.Timeout;

  constructor(
    private readonly db: DatabaseSync,
    private readonly cas: ContentAddressedStore,
    private readonly scheduler: Scheduler,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_media_uploads(
      id TEXT PRIMARY KEY, device TEXT NOT NULL, role TEXT NOT NULL,
      pos INTEGER NOT NULL, expires INTEGER NOT NULL, doc TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS native_media_uploads_by_expiry ON native_media_uploads(expires);
    CREATE INDEX IF NOT EXISTS native_media_uploads_by_device ON native_media_uploads(device, expires);
    CREATE TABLE IF NOT EXISTS native_media_receipts(
      id TEXT PRIMARY KEY, device TEXT NOT NULL, role TEXT NOT NULL,
      sha256 TEXT NOT NULL, asset_id TEXT NOT NULL, expires INTEGER NOT NULL, doc TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS native_media_receipts_by_expiry ON native_media_receipts(expires);
    CREATE INDEX IF NOT EXISTS native_media_receipts_by_device ON native_media_receipts(device, expires);`);
  }

  /** Writes to one upload are serialised; other uploads never wait for it. */
  private key(upload: string): string {
    return `media-upload:${upload}`;
  }

  /** The pending row, bound to the actor's device and role and still live. */
  private find(actor: Actor, id: string): { pos: number; expires: number; declaration: Declaration } {
    const row = this.db.prepare(
      "SELECT pos,expires,doc FROM native_media_uploads WHERE id=? AND device=? AND role=? AND expires>?",
    ).get(id, actor.device, actor.role, Date.now()) as { pos: number; expires: number; doc: string } | undefined;
    if (!row) editorFailure("NOT_FOUND", "上传任务不存在或已过期");
    // Read-back is validated rather than trusted: the doc is typed data.
    return {
      pos: Number(row.pos),
      expires: Number(row.expires),
      declaration: DeclarationSchema.parse(JSON.parse(row.doc)),
    };
  }

  /** The completed receipt for an upload, when this actor may still see it. */
  private receipt(actor: Actor, id: string): { sha256: string; assetId: string; asset: NativeAsset } | undefined {
    const row = this.db.prepare(
      "SELECT sha256,asset_id,doc FROM native_media_receipts WHERE id=? AND device=? AND role=? AND expires>?",
    ).get(id, actor.device, actor.role, Date.now()) as
      { sha256: string; asset_id: string; doc: string } | undefined;
    if (!row) return undefined;
    return {
      sha256: String(row.sha256),
      assetId: String(row.asset_id),
      asset: StoredAssetSchema.parse(JSON.parse(row.doc)),
    };
  }

  /**
   * Begin an upload, or resume one with the identical declaration.
   *
   * A resumed connection can arrive before the previous connection's last
   * chunk is durable, so it queues behind that upload's writer and reports
   * the offset that is actually recorded.
   */
  async begin(
    actor: Actor,
    input: { name: string; bytes: number; mediaType?: string; resume?: string },
    authorize: () => void,
  ): Promise<{ upload: string; offset: number; expiresAt: number }> {
    authorize();
    const { resume, ...spec } = parseInput(BeginSchema, input);
    rejectLegacyProjectName(spec.name);
    if (resume) {
      return this.scheduler.write(this.key(resume), async () => {
        authorize();
        const pending = this.find(actor, resume);
        if (pending.declaration.name !== spec.name ||
            pending.declaration.bytes !== spec.bytes ||
            pending.declaration.mediaType !== spec.mediaType) {
          editorFailure("IDEMPOTENCY_CONFLICT", "续传参数与原任务不一致");
        }
        return { upload: resume, offset: pending.pos, expiresAt: pending.expires };
      });
    }
    const now = Date.now();
    const count = this.db.prepare(
      "SELECT COUNT(*) AS n FROM native_media_uploads WHERE device=? AND expires>?",
    ).get(actor.device, now) as { n: number };
    if (Number(count.n) >= maxActiveUploads) {
      editorFailure("RESOURCE_EXHAUSTED", "未完成上传过多，请先清理");
    }
    const upload = randomUUID();
    const expiresAt = now + ttl;
    this.db.prepare("INSERT INTO native_media_uploads VALUES(?,?,?,?,?,?)")
      .run(upload, actor.device, actor.role, 0, expiresAt, JSON.stringify(spec));
    this.armDeadline();
    return { upload, offset: 0, expiresAt };
  }

  /**
   * Append one chunk. The offset must be exactly the recorded position and
   * the chunk's hash is verified before any byte is written; the lease slides
   * only once the bytes are durable. Authorization is rechecked after the
   * disk write, because the device may have been revoked while it landed.
   */
  async chunk(
    actor: Actor,
    input: { upload: string; offset: number; sha256: string },
    body: Uint8Array,
    authorize: () => void,
  ): Promise<{ upload: string; offset: number; expiresAt: number }> {
    authorize();
    const p = parseInput(ChunkSchema, input);
    return this.scheduler.write(this.key(p.upload), async () => {
      authorize();
      const pending = this.find(actor, p.upload);
      if (p.offset !== pending.pos || !body.length || body.length > 256 * 1024 ||
          p.offset + body.length > pending.declaration.bytes) {
        editorFailure("RANGE_NOT_SATISFIABLE", "分块偏移或大小错误");
      }
      if (sha256Bytes(body) !== p.sha256) editorFailure("ARTIFACT_HASH_MISMATCH", "分块校验失败");
      await this.cas.writeUploadChunk(p.upload, BigInt(p.offset), body);
      authorize();
      const offset = p.offset + body.length;
      const expiresAt = Date.now() + ttl;
      // expires>0 catches a revocation that landed during the disk write.
      const updated = this.db.prepare(
        "UPDATE native_media_uploads SET pos=?,expires=? WHERE id=? AND device=? AND role=? AND expires>0",
      ).run(offset, expiresAt, p.upload, actor.device, actor.role);
      if (!updated.changes) editorFailure("NOT_FOUND", "上传任务已失效");
      this.armDeadline();
      return { upload: p.upload, offset, expiresAt };
    });
  }

  /**
   * Finish an upload: commit the temporary bytes into the CAS under the
   * declared whole-file hash, register them as native media, and store the
   * asset in a receipt before the temporary upload is removed. A retry of the
   * same finish returns the stored asset; a different hash or asset id for
   * the same upload is a conflict.
   */
  async finish(
    actor: Actor,
    input: { upload: string; sha256: string; assetId: string },
    authorize: () => void,
    signal?: AbortSignal,
  ): Promise<NativeAsset> {
    authorize();
    const p = parseInput(FinishSchema, input);
    return this.scheduler.write(this.key(p.upload), async () => {
      authorize();
      const prior = this.receipt(actor, p.upload);
      if (prior) {
        if (prior.sha256 !== p.sha256 || prior.assetId !== p.assetId) {
          editorFailure("IDEMPOTENCY_CONFLICT", "上传回执与素材声明不符");
        }
        return prior.asset;
      }
      if (signal?.aborted) editorFailure("CANCELLED", "上传已取消");
      const pending = this.find(actor, p.upload);
      if (pending.pos !== pending.declaration.bytes) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "素材尚未传输完整");
      }
      const ref = await this.cas.commitUpload(
        p.upload,
        p.sha256,
        String(pending.pos),
        pending.declaration.mediaType ?? mediaType(pending.declaration.name),
      );
      // Committing and probing take real time; the authorization that allowed
      // the request may have been revoked while they ran.
      authorize();
      if (signal?.aborted) editorFailure("CANCELLED", "上传已取消");
      const asset = await registerStoredMedia(this.cas, ref, { id: p.assetId }, signal);
      authorize();
      if (signal?.aborted) editorFailure("CANCELLED", "上传已取消");
      // The receipt and pending-row removal commit together. The temporary
      // unlink happens afterwards: a retry always returns the committed asset,
      // and CAS's age-based temporary collection is the final cleanup backstop.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("INSERT INTO native_media_receipts VALUES(?,?,?,?,?,?,?)")
          .run(p.upload, actor.device, actor.role, p.sha256, p.assetId, Date.now() + ttl, JSON.stringify(asset));
        this.db.prepare("DELETE FROM native_media_uploads WHERE id=?").run(p.upload);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      await this.cas.removeTemporaryUpload(p.upload).catch(() => {});
      this.armDeadline();
      return asset;
    });
  }

  /**
   * Abort a pending upload. Only the temporary bytes and the pending row are
   * removed; a committed CAS object or a completed receipt is never touched.
   */
  async abort(actor: Actor, input: { upload: string }, authorize: () => void): Promise<null> {
    authorize();
    const p = parseInput(AbortSchema, input);
    return this.scheduler.write(this.key(p.upload), async () => {
      authorize();
      this.find(actor, p.upload);
      await this.remove(p.upload);
      return null;
    });
  }

  /**
   * Revoke a device. Rows are invalidated synchronously so no in-flight
   * request can renew them, then temporary files are unlinked once any write
   * already in flight has finished. Committed CAS objects are not touched.
   */
  revoke(device: string): void {
    this.db.prepare("UPDATE native_media_uploads SET expires=0 WHERE device=?").run(device);
    this.db.prepare("DELETE FROM native_media_receipts WHERE device=?").run(device);
    this.clean();
  }

  /** Remove the temporary bytes and the pending row for one upload. */
  private async remove(id: string): Promise<void> {
    await this.cas.removeTemporaryUpload(id);
    this.db.prepare("DELETE FROM native_media_uploads WHERE id=?").run(id);
  }

  private armDeadline(retry = false): void {
    clearTimeout(this.deadline);
    const next = this.db.prepare(`SELECT expires FROM native_media_uploads UNION ALL
      SELECT expires FROM native_media_receipts ORDER BY expires LIMIT 1`).get() as
      { expires: number } | undefined;
    if (!next) return;
    const delay = Math.min(2_147_483_647, Math.max(retry ? 60_000 : 1, Number(next.expires) - Date.now()));
    this.deadline = setTimeout(() => this.clean(), delay).unref();
  }

  private clean(): void {
    const work = this.clearExpired().catch(() => {
      try { this.armDeadline(true); } catch { /* the database is gone; nothing left to arm */ }
    });
    this.cleaning.add(work);
    void work.finally(() => this.cleaning.delete(work));
  }

  /**
   * Remove expired receipts and uploads. Each removal queues behind that
   * upload's writer and rechecks the lease once it runs: a chunk may have
   * renewed the upload while the removal waited in line.
   */
  async clearExpired(): Promise<void> {
    const now = Date.now();
    this.db.prepare("DELETE FROM native_media_receipts WHERE expires<=?").run(now);
    const expired = this.db.prepare("SELECT id FROM native_media_uploads WHERE expires<=?")
      .all(now) as { id: string }[];
    await Promise.all(expired.map(row => this.scheduler.write(this.key(String(row.id)), async () => {
      const stale = this.db.prepare("SELECT id FROM native_media_uploads WHERE id=? AND expires<=?")
        .get(String(row.id), Date.now());
      if (stale) await this.remove(String(row.id));
    })));
    this.armDeadline();
  }

  /** Stop the expiry timer and wait for cleaners and all scheduled work. */
  async drain(): Promise<void> {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    await Promise.all([...this.cleaning]);
    await this.scheduler.drain();
    // A cleaner or upload may have armed the next deadline while draining.
    clearTimeout(this.deadline);
    this.deadline = undefined;
  }
}
