import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { mediaType, probeAsset, verifyMedia } from "./media.js";
import { prepareStill } from "./still.js";
import { subtitleCommand, subtitleFormat } from "./subtitles.js";
import { observe, type Observation } from "./observe.js";
import { FrameIndex } from "./frame-index.js";
import { CreateProjectSchema, NameSchema, MediaNameSchema, editorFailure, type CreateProject, type FilmCommand } from "@ave/contracts";
import { CutRoom, validCursor } from "./cut.js";
import type { Checkout, Cursor, Input, Revision } from "@ave/contracts";
import { Transfers } from "./transfers.js";
import type { BlobRef, DocumentCommand, EventListener, ExportOptions, FrameRange, Prompt } from "@ave/contracts";
import { LocalWorkspace } from "./workspace.js";
import { Assistant } from "./pi/assistant.js";
import type { ModelOptions } from "./pi/models.js";
import { Devices } from "./devices.js";
import { PushBroker, expoChannel, type PushChannel } from "./push.js";
import { Delivery } from "./delivery.js";
import { Workers, type WorkerPlugin } from "./workers.js";
import type { WorkRequest } from "@ave/contracts";
import { JobQueue } from "./queue.js";
import { ReviewBook } from "./review.js";
import { Serial } from "./serial.js";
import { FilmCraft } from "./filmcraft.js";
import { Store, active, type Workspace } from "./store.js";
import { NativeProjectService } from "./native/service.js";
import { documentOf, readLegacyAssets } from "./native/legacy-migration-service.js";
import type { LegacyRevisionSource } from "./native/legacy-migration-service.js";

export interface StudioOptions {
  root: string;
  models?: ModelOptions;
  workers?: WorkerPlugin[];
  push?: PushChannel;
}

export class Studio {
  private readonly store: Store;
  /**
   * The native backend. It is a separate service with its own tables, so a
   * native project never shares state with a legacy one and adopting it cannot
   * change what an existing project resolves to.
   */
  readonly native: NativeProjectService;
  private readonly film: FilmCraft;
  private readonly frameIndex: FrameIndex;
  private readonly cas: ContentAddressedStore;
  private readonly queue: JobQueue;
  private readonly assistant: Assistant;
  readonly cut: CutRoom;
  readonly workers: Workers;
  readonly transfers: Transfers;
  readonly devices: Devices;
  readonly push: PushBroker;
  readonly review: ReviewBook;
  private readonly writers = new Serial();
  private closed = false;

  static async open(options: StudioOptions) {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    const studio = new Studio(await realpath(options.root), options);
    try {
      await studio.cas.initialize();
      await studio.store.staging.recover();
      await studio.transfers.clearExpired();
      studio.queue.start();
      return studio;
    } catch (error) {
      await studio.close();
      throw error;
    }
  }

  private constructor(readonly root: string, options: StudioOptions) {
    this.store = new Store(root);
    this.frameIndex = new FrameIndex(this.store.db);
    this.devices = new Devices(this.store, device => {
      this.push.revoke(device);
      this.transfers.revoke(device);
    });
    this.push = new PushBroker(this.store, options.push ?? expoChannel(root));
    this.cas = new ContentAddressedStore(join(root, "cas"));
    this.native = new NativeProjectService(this.store.db, this.cas, root);
    this.film = new FilmCraft(root, this.cas, this.store.staging);
    this.review = new ReviewBook(this.store, this.cas);
    this.cut = new CutRoom(this.film, this.cas);
    this.transfers = new Transfers(this, this.store, this.cas);
    this.assistant = new Assistant(this, this.store, this.cas, options.models);
    const delivery = new Delivery(this.film, this.cas);
    this.workers = new Workers(this, this.cas, this.frameIndex, this.store.staging, options.workers ?? []);
    this.queue = new JobQueue(this.store, this.cas, (job, signal, step) => {
      const revision = this.store.revision(job.revision, job.project);
      return job.input.kind === "worker" ? this.workers.execute(job, revision, signal, step)
        : delivery.execute(job, revision, signal, step);
    });
  }

  /**
   * Read the legacy revision a migration names, for the native dispatcher.
   *
   * The identifiers are resolved here, against the projects this daemon
   * already holds, so a migration can never be pointed at a file it does not
   * manage. The document must still hash to what the revision recorded, and
   * the media is read out of the content store rather than from a path.
   */
  async legacyRevision(project: string, revisionId?: string): Promise<LegacyRevisionSource> {
    const workspace = this.store.workspace(project);
    const id = revisionId ?? active(workspace).head;
    const revision = this.store.revision(id, project);
    const file = this.film.path(project, revision.id);
    const document = await documentOf(file);
    return {
      document,
      hash: revision.hash,
      // The assets as the legacy revision recorded them, so a backup can be
      // taken from the same list the migration read.
      legacyAssets: revision.assets,
      assets: await readLegacyAssets(this.cas, revision.assets),
    };
  }

  /**
   * Take the backup a migration needs before it changes anything.
   *
   * The plan requires an older application to be able to open the legacy
   * project from a backup taken before the migration. The backup lives beside
   * the projects, not inside the one being migrated.
   */
  async backupLegacy(source: LegacyRevisionSource, project: string, revision: string) {
    const { backupLegacyProject } = await import("./native/legacy-backup.js");
    return backupLegacyProject({
      root: this.root, project, revision,
      document: source.document, hash: source.hash,
      assets: source.legacyAssets, cas: this.cas,
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.native.drain();
    await this.assistant.close();
    await this.transfers.close();
    await this.writers.drain();
    await this.frameIndex.drain();
    await this.queue.close();
    await this.cut.close();
    await this.push.close();
    this.store.close();
  }

  async createProject(input: CreateProject) {
    const request = CreateProjectSchema.parse(input);
    const id = randomUUID();
    const branch = randomUUID();
    const first = await this.film.create(id, request);
    return this.store.save({
      id, name: request.name, updatedAt: first.createdAt, version: 1, notify: true,
      activeBranch: branch, branches: [{ id: branch, name: "主线", head: first.id, fork: null }],
      redo: {}, cursor: { frame: 0, selection: [] },
    }, first);
  }

  ask(id: string, version: number, prompt: Prompt) {
    return this.assistant.ask(this.store.view(this.store.workspace(id, version)), prompt);
  }
  waitForTurn(id: string) { return this.assistant.wait(id); }
  steer(id: string, text: string) { return this.assistant.steer(id, text); }
  stop(id: string) { return this.assistant.stop(id); }
  get models() { return this.assistant.models; }
  conversation(project: string, branch: string, before?: string) {
    return this.assistant.log.page(project, branch, before);
  }
  reviews(project: string, branch: string, offset?: number) { return this.review.list(project, branch, offset); }
  decide(project: string, version: number, choice: "accept" | "revise", feedback = "") {
    const p = this.store.view(this.store.workspace(project, version));
    return this.review.decide(p, choice, feedback);
  }
  commands() { return this.film.commands(); }
  inspect(id: string, version: number, commands: FilmCommand[], signal?: AbortSignal) {
    const w = this.store.workspace(id, version);
    return this.film.inspect(id, this.store.revision(active(w).head, id), w.cursor, commands, signal);
  }
  subscribe(listener: EventListener) { return this.store.subscribe(listener); }
  events(afterSeq: number, limit?: number) { return this.store.events(afterSeq, limit); }
  job(id: string) { return this.queue.get(id); }
  jobs(project: string, offset?: number) { return this.queue.list(project, offset); }
  waitForJob(id: string, signal?: AbortSignal) { return this.queue.wait(id, signal); }
  approve(id: string, digest: string, allow: boolean) { return this.queue.approve(id, digest, allow); }
  cancel(id: string) { return this.queue.cancel(id); }

  enterCut(id: string, version: number, mode: Checkout["mode"], cursor?: Cursor) {
    return this.writers.run(id, async () => {
      const w = this.store.workspace(id, version);
      return this.cut.open(this.store.view(w), this.store.revision(active(w).head, id), mode, cursor);
    });
  }

  async currentCut() {
    // A reload may have interrupted the reply to enter, save or discard.
    await this.writers.drain();
    return this.cut.current();
  }

  discardCut(id: string, lease: string) {
    return this.writers.run(id, async () => { await this.cut.discard(id, lease); return null; });
  }

  saveCut(p: Input<"cut.save">, bytes?: Uint8Array) {
    return this.writers.run(p.project, async () => {
      const room = this.cut.get(p.project, p.lease);
      const w = this.store.workspace(p.project, p.version);
      const branch = active(w);
      const parent = this.store.revision(branch.head, p.project);
      if (room.checkout.revision !== parent.id) editorFailure("REVISION_CONFLICT", "精剪基线已失效");
      if (room.native && bytes) editorFailure("PERMISSION_DENIED", "原生精剪只接受窗口自身的保存");
      const native = await room.native?.save();
      const document = native?.bytes ?? bytes;
      // A web client may resend a saved checkout after a lost reply.
      // A matching document still carries a new cursor, but no new edit.
      const saved = document && (room.native || sha256Bytes(document) !== room.checkout.blob.sha256)
        ? await this.cut.apply(room, parent, document, !p.leave) : undefined;
      const revision = saved?.revision;
      const cursor = validCursor(native?.cursor ?? p.cursor, revision?.timeline ?? parent.timeline);
      if (revision) {
        branch.head = revision.id;
        w.redo[branch.id] = [];
        w.cursor = revision.cursor = cursor;
      }
      const project = revision ? this.store.save(this.advance(w), revision)
        : this.store.metadata(w.id, w.version, { cursor });
      if (native) room.native!.published(native.hash);
      if (p.leave) await this.cut.discard(p.project, p.lease);
      else {
        const assets = new Map(project.assets.map(a => [a.id, a]));
        const media = room.checkout.media.flatMap(m => {
          const asset = assets.get(m.asset);
          return asset ? [{ ...m, item: asset.item, aliases: asset.aliases }] : [];
        });
        room.checkout = { ...room.checkout, version: project.version, revision: project.revision, cursor,
          blob: saved?.blob ?? room.checkout.blob, media };
      }
      return project;
    });
  }

  processMedia(project: string, version: number, input: WorkRequest) {
    const p = this.store.view(this.store.workspace(project, version));
    return this.queue.request(p, this.workers.plan(p, input));
  }

  preview(project: string, version: number, range?: FrameRange) {
    return this.queue.request(this.store.view(this.store.workspace(project, version)), { kind: "preview", range });
  }

  proxy(project: string, version: number, asset: string) {
    return this.queue.request(this.store.view(this.store.workspace(project, version)), { kind: "proxy", asset });
  }

  exportFilm(project: string, version: number, options: ExportOptions) {
    return this.queue.exportFilm(this.store.view(this.store.workspace(project, version)), options);
  }

  exportDocument(project: string, version: number, command: DocumentCommand) {
    return this.queue.exportDocument(this.store.view(this.store.workspace(project, version)), command);
  }

  attachResult(id: string, version: number, jobId: string) {
    const job = this.job(jobId);
    if (job.project !== id || job.input.kind !== "worker" || job.status !== "succeeded" ||
        !job.result?.qa || !job.result.worker)
      editorFailure("INVALID_ARGUMENT", "只能导入本工程已验证的音视频模型产物");
    const { blob, qa } = job.result;
    const name = "模型-" + jobId.slice(0, 8) + (qa.video ? ".mov" : ".wav");
    return this.addAsset(id, version, name, false, async () => {
      if (!await this.cas.verifyBlob(blob)) editorFailure("QA_FAILED", "产物完整性检查失败");
      return blob;
    });
  }

  importFile(id: string, version: number, file: string, place = true) {
    return this.addAsset(id, version, basename(file), place, () => this.cas.importFile(file, mediaType(file)));
  }

  workspace(id: string) { return LocalWorkspace.open(this.root, id, this.cas); }

  private async prepareMedia(source: BlobRef) {
    const path = this.cas.pathFor(source);
    const { info, grid } = await probeAsset(path);
    if (info.video && info.frames === null)
      info.frames = (await this.frameIndex.ensure(source.sha256, path)).frames;
    return prepareStill(this.cas, this.store.staging, source, info, grid);
  }

  async observeSource(name: string, source: BlobRef, query: Observation, signal?: AbortSignal) {
    const media = await this.prepareMedia(source);
    const asset = { id: query.asset, item: 1, name, ...media };
    const file = this.cas.pathFor(query.kind === "timing" ? source : media.editSource ?? source);
    const result = await observe(asset, file, query, signal, this.frameIndex);
    delete result.details.item;
    return result;
  }

  private async importMedia(id: string, parent: Revision, name: string, source: BlobRef, place: boolean) {
    const media = await this.prepareMedia(source);
    return this.film.add(id, parent, { id: randomUUID(), name, ...media }, place);
  }

  addAsset(id: string, version: number, filename: string, place: boolean, acquire: () => Promise<BlobRef>,
    commitUpload?: () => void) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const branch = active(w);
      const result = MediaNameSchema.safeParse(filename);
      if (!result.success) editorFailure("INVALID_ARGUMENT", "无效的媒体文件名");
      const name = result.data;
      const format = subtitleFormat(name);
      if (format && !place) editorFailure("INVALID_ARGUMENT", "字幕需要直接导入时间线");
      const source = await acquire();
      const parent = this.store.revision(branch.head, id);
      const revision = format
        ? await this.film.edit(id, parent, w.cursor, [await subtitleCommand(this.cas, name, source, format)], "导入 " + name)
        : await this.importMedia(id, parent, name, source, place);
      const inherited = place ? null : this.store.selfReview(branch.head);
      branch.head = revision.id;
      w.redo[branch.id] = [];
      return this.store.transaction(() => {
        // A lost reply must leave both the import and its acknowledgement durable.
        commitUpload?.();
        // Adding a worker artifact to the bin cannot clear an unfinished review.
        return this.store.save(this.advance(w), revision, inherited === "pass" ? null : inherited);
      });
    });
  }

  async observe(id: string, revision: string, query: Observation, signal?: AbortSignal) {
    const asset = this.store.revision(revision, id).assets.find(item => item.id === query.asset);
    if (!asset) editorFailure("ASSET_NOT_FOUND", "该版本中没有指定素材");
    if (!await verifyMedia(this.cas, asset))
      editorFailure("ARTIFACT_HASH_MISMATCH", "素材完整性校验失败");
    const input = query.kind === "timing" ? asset.source : asset.editSource ?? asset.source;
    return observe(asset, this.cas.pathFor(input), query, signal, this.frameIndex);
  }

  renderFrame(id: string, revision: string, frame: number, signal?: AbortSignal) {
    return this.film.frame(id, this.store.revision(revision, id), frame, signal);
  }

  private advance(workspace: Workspace) {
    workspace.version++;
    workspace.updatedAt = Date.now();
    return workspace;
  }

  edit(id: string, version: number, commands: FilmCommand[], label = "批量剪辑", actor: "owner" | "pi" = "owner") {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const branch = active(w);
      if (actor === "pi" && this.store.selfReview(branch.head) === "watch")
        editorFailure("WORKFLOW_STATE", "请先用 ave_inspect 回看并评价当前剪辑");
      const revision = await this.film.edit(id, this.store.revision(branch.head, id), w.cursor, commands, NameSchema.parse(label));
      w.cursor = validCursor(revision.cursor ?? w.cursor, revision.timeline);
      branch.head = revision.id;
      w.redo[branch.id] = [];
      return this.store.save(this.advance(w), revision, actor === "pi" ? "watch" : null);
    });
  }

  navigate(id: string, version: number, direction: "undo" | "redo") {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const branch = active(w);
      const redo = w.redo[branch.id] ??= [];
      if (direction === "undo") {
        const current = this.store.revision(branch.head, id);
        if (!current.parent) editorFailure("WORKFLOW_STATE", "没有可以撤销的修改");
        redo.push(branch.head);
        branch.head = current.parent;
      } else {
        branch.head = redo.pop() ?? editorFailure("WORKFLOW_STATE", "没有可以重做的修改");
      }
      const target = this.store.revision(branch.head, id);
      w.cursor = validCursor(target.cursor ?? w.cursor, target.timeline);
      return this.store.save(this.advance(w));
    });
  }

  fork(id: string, version: number, name: string, from?: string, fresh = false) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const origin = active(w);
      const revision = this.store.revision(from ?? origin.head, id);
      const branch = { id: randomUUID(), name: NameSchema.parse(name), head: revision.id, fork: origin.id };
      if (!fresh) await this.assistant.fork(id, origin.id, branch.id, revision.id);
      w.branches.push(branch);
      w.activeBranch = branch.id;
      w.cursor = validCursor(origin.head === revision.id ? w.cursor : revision.cursor ?? w.cursor, revision.timeline);
      return this.store.save(this.advance(w));
    });
  }

  archiveBranch(id: string, version: number, target: string) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const branch = w.branches.find(b => b.id === target) ?? editorFailure("NOT_FOUND", "对话不存在");
      this.store.assertIdleBranch(id, target);
      w.branches = w.branches.filter(b => b.id !== target);
      if (!w.branches.length) w.branches.push({ id: randomUUID(), name: "主线", head: branch.head, fork: null });
      for (const child of w.branches) if (child.fork === target) child.fork = branch.fork;
      if (w.activeBranch === target) {
        w.activeBranch = w.branches[0].id;
        const head = this.store.revision(active(w).head, id);
        w.cursor = validCursor(head.cursor ?? { frame: 0, selection: [] }, head.timeline);
      }
      return this.store.save(this.advance(w));
    });
  }

  switchBranch(id: string, version: number, target: string) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      if (!w.branches.some(branch => branch.id === target)) editorFailure("NOT_FOUND", "分支不存在");
      w.activeBranch = target;
      const head = this.store.revision(active(w).head, id);
      w.cursor = validCursor(head.cursor ?? { frame: 0, selection: [] }, head.timeline);
      return this.store.save(this.advance(w));
    });
  }

  latest() { return this.store.latest(); }
  activity() { return this.store.activity(); }
  listProjects(offset?: number) { return this.store.listProjects(offset); }
  rename(id: string, version: number, name: string) {
    return this.writers.run(id, async () => this.store.metadata(id, version, { name: NameSchema.parse(name) }));
  }
  archive(id: string, version: number) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      return this.store.archive(id, version);
    });
  }
  notifications(id: string, version: number, enabled: boolean) {
    return this.writers.run(id, async () => this.store.metadata(id, version, { notify: enabled }));
  }

  project(id: string) {
    return this.store.view(this.store.workspace(id));
  }
}
