import { executePython } from "./python-runner.js";
import { guardMemory } from "./resource-budget.js";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { mediaType, probeAsset, verifyMedia } from "./media.js";
import { prepareStill } from "./still.js";
import { subtitleCommand, subtitleFormat } from "./subtitles.js";
import { observe, type Observation } from "./observe.js";
import { FrameIndex } from "./frame-index.js";
import { ManualVersions } from "./manual-versions.js";
import { binaries, run } from "./process.js";
import { mediaInput } from "./media.js";
import { Versions } from "./versions.js";
import { isStill, CreateProjectSchema, NameSchema, MediaNameSchema, editorFailure, type CreateProject, type FilmCommand } from "@ave/contracts";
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

export interface StudioOptions {
  root: string;
  models?: ModelOptions;
  workers?: WorkerPlugin[];
  push?: PushChannel;
}

export class Studio {
  private readonly store: Store;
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
  readonly panel: ManualVersions;
  private readonly graph: Versions;
  private readonly delivery: Delivery;
  private timer?: NodeJS.Timeout;
  private scanning?: Promise<void>;

  static async open(options: StudioOptions) {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    const studio = new Studio(await realpath(options.root), options);
    try {
      await studio.cas.initialize();
      await studio.store.staging.recover();
      await studio.transfers.clearExpired();
      await studio.restoreOriginals();
      studio.queue.start();
      const poll = () => {
        studio.scanning = studio.scanFolders().finally(() => {
          if (!studio.closed) studio.timer = setTimeout(poll, 5000).unref();
        });
      };
      poll();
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
    this.film = new FilmCraft(root, this.cas, this.store.staging);
    this.review = new ReviewBook(this.store, this.cas);
    this.cut = new CutRoom(this.film, this.cas);
    this.transfers = new Transfers(this, this.store, this.cas);
    this.assistant = new Assistant(this, this.store, this.cas, options.models);
    this.graph = new Versions(this.store);
    this.panel = new ManualVersions(this.store, this.graph);
    this.delivery = new Delivery(this.film, this.cas);
    this.workers = new Workers(this, this.cas, this.frameIndex, this.store.staging, options.workers ?? []);
    this.queue = new JobQueue(this.store, this.cas, (job, signal, step) => {
      const revision = this.store.revision(job.revision, job.project);
      return job.input.kind === "worker" ? this.workers.execute(job, revision, signal, step)
        : this.delivery.execute(job, revision, signal, step);
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    await this.scanning;
    await this.assistant.close();
    await this.transfers.close();
    await this.writers.drain();
    await this.frameIndex.drain();
    await this.queue.close();
    await this.cut.close();
    await this.push.close();
    this.store.close();
  }

  versions(id: string, offset = 0) {
    return this.graph.list(this.store.workspace(id), offset);
  }

  private blank(id: string) {
    const row = this.store.db.prepare("SELECT id FROM revisions WHERE project=? ORDER BY rowid LIMIT 1").get(id);
    return this.store.revision(String(row!.id), id);
  }

  private async original(id: string, name: string, source: BlobRef) {
    const r = await this.importMedia(id, this.blank(id), name, source, true);
    if (!r.assets[0].info.video || isStill(r.assets[0])) editorFailure("INVALID_ARGUMENT", "请选择视频");
    r.parent = null;
    return r;
  }

  private register(id: string, r: Revision) {
    this.graph.insert(id, r);
    this.graph.add(id, r, [], "original", r.assets[0].name, null);
  }

  // A folder grant is published after project.create. Reconcile both new grants and later copies.
  private async restoreOriginals() {
    for (const { id, name, source } of this.graph.missingOriginals()) {
      const known = this.graph.source(id, source.sha256, name) || this.graph.output(id, source.sha256);
      // Unavailable legacy media stays queued for a later launch. Never rewrite old snapshots.
      const root = known ? undefined : await this.original(id, name, source).catch(() => undefined);
      if (!known && !root) continue;
      this.store.transaction(() => {
        if (root) this.register(id, root);
        this.graph.migrated(id, source.sha256, name);
      });
    }
  }

  private async scanFolders() {
    const files = await readdir(join(this.root, "desktop")).catch(() => []);
    for (const file of files) {
      if (this.closed) return;
      const id = /^sources-([a-f0-9-]+)\.json$/.exec(file)?.[1];
      if (id) await this.syncVersions(id).catch(() => undefined);
    }
  }

  async syncVersions(id: string) {
    this.store.workspace(id);
    const workspace = await this.workspace(id);
    let added = 0, incomplete = false;
    if (workspace) {
      for await (const file of workspace.videos()) {
        if (this.closed) break;
        if (!file) { incomplete = true; continue; }
        if (this.graph.seen(id, file.fingerprint)) continue;
        try {
          const { source, name } = await file.read();
          await this.writers.run(id, async () => {
            this.store.workspace(id);
            if (this.graph.seen(id, file.fingerprint)) return;
            const r = this.graph.output(id, source.sha256) || this.graph.source(id, source.sha256, name)
              ? undefined : await this.original(id, name, source);
            this.store.transaction(() => {
              if (r) { this.register(id, r); added++; }
              this.graph.remember(id, file.fingerprint);
            });
          });
        } catch { incomplete = true; }
      }
    }
    return { added, incomplete };
  }

  checkoutVersion(id: string, version: number, parents: string[], signal?: AbortSignal) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      if (!parents.length || parents.length > 16 || new Set(parents).size !== parents.length)
        editorFailure("INVALID_ARGUMENT", "请选择不同的视频版本");
      const nodes = parents.map(key => this.graph.node(id, key));
      const b = active(w);
      if (JSON.stringify(this.graph.bases(id, b.head)) === JSON.stringify(parents)) return this.store.view(w);
      const parked = this.graph.parked(b.id, parents);
      const merge = !parked && nodes.length > 1;
      let target = this.store.revision(parked ? String(parked.head) : nodes[0].id, id);
      if (merge) {
        target = this.blank(id);
        for (const node of nodes) {
          const r = this.store.revision(node.id, id);
          const raw = node.kind === "original" ? r.assets[0] : undefined;
          const source = raw?.source ?? await this.delivery.mergeInput(id, r, signal);
          target = await this.importMedia(id, target, raw?.name ?? node.id + ".mov", source, true);
        }
        target.parent = null;
      }
      this.store.workspace(id, version);
      return this.store.transaction(() => {
        if (merge) {
          this.graph.insert(id, target);
          this.graph.tag(target, parents);
        }
        this.graph.switch(w, parents, target);
        return this.store.save(this.advance(w));
      });
    }, signal);
  }

  capture(p: Input<"version.capture">, blob?: BlobRef, check?: () => void) {
    return this.writers.run(p.project, async () => {
      const id = p.project;
      this.cut.guard(id);
      const w = this.store.workspace(id, p.version);
      this.panel.validate(p);
      const tmp = await this.store.staging.create("render");
      try {
        // A single untrimmed source can be graded at its native cadence. For complex
        // timelines normalize the renderer composition into a seekable intermediate.
        const pad = "pad=ceil(iw/2)*2:ceil(ih/2)*2";
        let filter = pad;
        let input = blob;
        if (!input && "asset" in p.source) {
          const { asset, revision } = p.source;
          const raw = this.store.revision(revision, id).assets.find(a => a.id === asset);
          if (!raw || !await verifyMedia(this.cas, raw)) editorFailure("ASSET_NOT_FOUND", "原片不可用");
          const part = JSON.parse(p.document).parts[0]?.[2];
          const light = part?.light ?? 100, contrast = part?.contrast ?? 100;
          if (![light,contrast].every(value => Number.isInteger(value) && value >= 0 && value <= 200))
            editorFailure("INVALID_ARGUMENT", "调色参数无效");
          const expr = "(val*" + light/100 + "-127.5)*" + contrast/100 + "+127.5";
          filter = "format=rgb24,lutrgb=r="+expr+":g="+expr+":b="+expr+","+pad;
          input = raw.source;
        }
        if (!input) editorFailure("INVALID_ARGUMENT", "缺少暂存画面");
        const file = join(tmp, "timeline.mp4");
        await run(binaries.ffmpeg, [
          "-nostdin","-v","error","-xerror",...mediaInput,...(blob ? ["-f","matroska"] : []),"-i",this.cas.pathFor(input),
          "-map","0:v:0","-map","0:a?","-vf",filter,
          "-c:v","libx264","-threads","3","-crf","15","-preset","veryfast","-pix_fmt","yuv420p",
          "-c:a","aac","-b:a","192k","-movflags","+faststart",file,
        ], { timeout: 3600000 });
        const source = await this.cas.importFile(file, "video/mp4");
        let bin = this.blank(id);
        const original = "asset" in p.source ? p.source.asset : undefined;
        const previous = this.store.revision("asset" in p.source ? p.source.revision : p.parent, id);
        for (const a of previous.assets) {
          if (a.id === original || this.graph.source(id, a.source.sha256, a.name))
            bin = await this.film.reuse(id, bin, a);
        }
        const r = await this.importMedia(id, bin, "手动剪辑-" + randomUUID().slice(0,8) + ".mp4", source, true);
        r.parent = p.parent;
        r.label = p.label;
        check?.();
        return this.store.transaction(() => {
          const node = this.panel.publish(p, r);
          this.graph.switch(w, [node.id], r);
          return { node, project: this.store.save(this.advance(w)) };
        });
      } finally { await this.store.staging.release(tmp); }
    });
  }

  async python(id: string, version: number, code: string, assets: string[], signal = new AbortController().signal) {
    const base = active(this.store.workspace(id, version)).head;
    if (this.store.selfReview(base) === "watch") editorFailure("WORKFLOW_STATE", "请先回看当前版本");
    const parent = this.store.revision(base, id);
    const files: string[] = [];
    for (const key of assets) {
      const asset = parent.assets.find(a => a.id === key);
      if (!asset || !await verifyMedia(this.cas, asset)) editorFailure("ASSET_NOT_FOUND", "输入素材不可用");
      files.push(this.cas.pathFor(asset.source));
    }
    const tmp = await this.store.staging.create("render");
    try {
      const { file, stdout } = await guardMemory(256 * 1024 ** 2, signal,
        child => executePython(tmp, code, files, child));
      if (!file) return { stdout };
      const project = await this.writers.run(id, async () => {
        this.cut.guard(id);
        const w = this.store.workspace(id, version);
        const b = active(w);
        const source = await this.cas.importFile(file, "video/mp4");
        let bin = this.blank(id);
        for (const asset of parent.assets) bin = await this.film.reuse(id, bin, asset);
        const r = await this.importMedia(id, bin, "Python-" + randomUUID().slice(0, 8) + ".mp4", source, true);
        signal.throwIfAborted();
        r.parent = base;
        r.label = "Python 剪辑";
        b.head = r.id;
        w.redo[b.id] = [];
        w.cursor = { frame: 0, selection: [] };
        return this.saveDraft(w, r, "watch");
      });
      return { stdout, project };
    } finally { await this.store.staging.release(tmp); }
  }

  commitVersion(id: string, version: number, label?: string) {
    return this.writers.run(id, async () => {
      this.cut.guard(id);
      const w = this.store.workspace(id, version);
      const b = active(w);
      const r = this.store.revision(b.head, id);
      const parents = this.graph.bases(id, r.id);
      if (parents[0] === r.id) return this.store.view(w);
      if (!parents.length && !(r.timeline.frames && this.store.selfReview(r.id) === "pass")) editorFailure("WORKFLOW_STATE", "请先选择视频版本");
      return this.store.transaction(() => {
        this.graph.add(id, r, parents, parents.length > 1 ? "merge" : "edit",
          label === undefined ? r.label : NameSchema.parse(label), b.id);
        return this.store.save(this.advance(w));
      });
    });
  }

  private saveDraft(w: Workspace, r: Revision, review: ReturnType<Store["selfReview"]> = null, extra?: string) {
    const parents = r.parent ? this.graph.bases(w.id, r.parent) : [];
    if (extra && !parents.includes(extra)) parents.push(extra);
    if (r.timeline.frames && r.parent) {
      // A clip can be placed from the bin in a later manual or AI edit.
      const before = this.store.revision(r.parent, w.id);
      const used = (rev: Revision) => new Set(rev.timeline.tracks.flatMap(t => t.clips.map(c => c.sourceItem ?? c.item)));
      const previous = used(before), current = used(r);
      for (const asset of r.assets) {
        if (!current.has(asset.item) || previous.has(asset.item)) continue;
        const root = this.graph.source(w.id, asset.source.sha256, asset.name);
        if (root && !parents.includes(root)) parents.push(root);
      }
    }
    return this.store.transaction(() => {
      const result = this.store.save(this.advance(w), r, review);
      this.graph.tag(r, parents);
      return result;
    });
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
      const project = revision ? this.saveDraft(w, revision)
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
      const first = place && !parent.assets.length && !parent.timeline.frames;
      const existing = !format ? this.graph.source(id, source.sha256, name) : undefined;
      if (first && existing && !this.graph.parked(branch.id, [existing])) {
        const root = this.store.revision(existing, id);
        return this.store.transaction(() => {
          commitUpload?.();
          this.graph.switch(w, [existing], root);
          return this.store.save(this.advance(w));
        });
      }
      const revision = format
        ? await this.film.edit(id, parent, w.cursor, [await subtitleCommand(this.cas, name, source, format)], "导入 " + name)
        : await this.importMedia(id, parent, name, source, place);
      const asset = !format && revision.assets.at(-1);
      const video = asset && asset.info.video && !isStill(asset) && !this.graph.output(id, source.sha256);
      const root = video && !existing ? first ? revision : await this.original(id, name, source) : undefined;
      const inherited = place ? null : this.store.selfReview(branch.head);
      branch.head = revision.id;
      w.redo[branch.id] = [];
      return this.store.transaction(() => {
        // A lost reply must leave both the import and its acknowledgement durable.
        commitUpload?.();
        // Adding a worker artifact to the bin cannot clear an unfinished review.
        if (root === revision) {
          const result = this.store.save(this.advance(w), revision);
          this.graph.add(id, revision, [], "original", name, null);
          return result;
        }
        if (root) this.register(id, root);
        return this.saveDraft(w, revision, inherited === "pass" ? null : inherited, place ? existing ?? root?.id : undefined);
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
        editorFailure("WORKFLOW_STATE", "请先用 filmcraft_inspect 回看并评价当前剪辑");
      const revision = await this.film.edit(id, this.store.revision(branch.head, id), w.cursor, commands, NameSchema.parse(label));
      w.cursor = validCursor(revision.cursor ?? w.cursor, revision.timeline);
      branch.head = revision.id;
      w.redo[branch.id] = [];
      return this.saveDraft(w, revision, actor === "pi" ? "watch" : null);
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
