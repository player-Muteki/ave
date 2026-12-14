import { randomUUID } from "node:crypto";
import {
  EditorError, JobInputSchema, JobSchema, audioExport, documentFormat, documentSubject, editorFailure, terminal,
  type DocumentCommand, type ExportOptions, type Job, type JobInput, type JobResult, type Project,
} from "@ave/contracts";
import { sha256Json, type ContentAddressedStore } from "@ave/cas";
import { Serial } from "./serial.js";
import { active, type Store } from "./store.js";

type Execution = (job: Job, signal: AbortSignal, step: (text: string) => void) => Promise<JobResult>;
type Row = { doc: string };
const read = (row: Row) => JobSchema.parse(JSON.parse(row.doc));

function needsApproval(input: JobInput) {
  return input.kind === "export" || input.kind === "document" || (input.kind === "worker" && input.worker.scope === "cloud");
}

function digest(job: Job) {
  const { id, project, branch, revision, version, input } = job;
  // Match the schema order used by save() after resolving export defaults.
  return sha256Json({ id, project, branch, revision, version, input: JobInputSchema.parse(input) });
}

export class JobQueue {
  private running?: { id: string; controller: AbortController; done: Promise<void> };
  private closed = false;
  private deadline?: NodeJS.Timeout;
  private unsubscribe?: () => void;

  private readonly requests = new Serial();

  constructor(private readonly store: Store, private readonly cas: ContentAddressedStore, private readonly execute: Execution) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
        status TEXT NOT NULL, created INTEGER NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_status ON jobs(status, created);
      CREATE INDEX IF NOT EXISTS project_jobs ON jobs(project, created DESC);
      CREATE INDEX IF NOT EXISTS approval_deadline ON jobs(json_extract(doc,'$.approval.expiresAt'))
        WHERE status='waiting';
    `);
  }

  start() {
    for (const row of this.store.db.prepare("SELECT doc FROM jobs WHERE status='running'").all() as Row[]) {
      const job = read(row);
      if (job.input.kind === "worker" && job.input.worker.scope === "cloud") {
        this.save({ ...job, status: "failed", step: "云端任务被中断", error: "请先核对云端执行情况，避免重复计费" });
      } else this.save({ ...job, status: "queued", step: "上次中断，等待重新执行" });
    }
    this.unsubscribe = this.store.subscribe(event => {
      if (event.kind === "project") this.reconcile(event.project);
    });
    this.reconcile();
    this.schedule();
  }

  private reconcile(project?: string) {
    const query = "SELECT doc FROM jobs WHERE status='waiting'" + (project ? " AND project=?" : "");
    const rows = this.store.db.prepare(query).all(...(project ? [project] : [])) as Row[];
    if (!rows.length) return;
    this.store.transaction(() => {
      for (const row of rows) {
        const job = read(row);
        const w = this.store.workspace(job.project);
        if (!job.approval || job.approval.expiresAt <= Date.now())
          this.save({ ...job, status: "rejected", step: "审批已过期" });
        else if (w.version !== job.version || active(w).head !== job.revision || w.activeBranch !== job.branch)
          this.save({ ...job, status: "cancelled", step: "工程版本已更新，请重新申请审批" });
      }
    });
    this.armDeadline();
  }

  private armDeadline() {
    clearTimeout(this.deadline);
    if (this.closed) return;
    const row = this.store.db.prepare(`SELECT json_extract(doc,'$.approval.expiresAt') AS expires
      FROM jobs WHERE status='waiting' ORDER BY expires LIMIT 1`).get();
    if (row) {
      const delay = Math.max(1, Math.min(2_147_483_647, Number(row.expires) - Date.now()));
      this.deadline = setTimeout(() => this.reconcile(), delay).unref();
    }
  }

  private save(value: Job): Job {
    const job = JobSchema.parse({ ...value, updatedAt: Date.now() });
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO jobs VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, doc=excluded.doc`)
        .run(job.id, job.project, job.status, job.createdAt, JSON.stringify(job));
      this.store.record({
        project: job.project, branch: job.branch, kind: "job", ref: job.id, status: job.status,
        summary: job.label + " · " + job.step,
        notify: this.store.workspace(job.project).notify && (job.status === "waiting" || terminal(job.status)),
      });
    });
    return job;
  }

  get(id: string) {
    const row = this.store.db.prepare("SELECT doc FROM jobs WHERE id=?").get(id) as Row | undefined;
    if (!row) editorFailure("NOT_FOUND", "任务不存在");
    return read(row);
  }

  list(project: string, offset = 0, count = 100) {
    return (this.store.db.prepare("SELECT doc FROM jobs WHERE project=? ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?")
      .all(project, Math.min(count, 250), offset) as Row[]).map(read);
  }

  exportFilm(project: Project, options: ExportOptions) {
    return this.enqueue(project, JobInputSchema.parse({ kind: "export", options }));
  }

  exportDocument(project: Project, command: DocumentCommand) {
    return this.enqueue(project, JobInputSchema.parse({ kind: "document", command }));
  }

  async request(project: Project, value: JobInput): Promise<Job> {
    const input = JobInputSchema.parse(value);
    if (input.kind === "preview" && project.captionCount) input.burnCaptions = true;
    if (input.kind === "proxy" && !project.assets.some(asset => asset.id === input.asset))
      editorFailure("ASSET_NOT_FOUND", "代理源素材不在当前工程中");
    if (needsApproval(input)) return this.enqueue(project, input);

    // The request lock covers validation and publication. A retry from a
    // second client must join the replacement, even after a daemon restart.
    const revision = input.kind === "proxy" ? null : project.revision;
    return this.requests.run(sha256Json([project.id, revision, input]), async () => {
      this.store.workspace(project.id, project.version);
      const row = this.store.db.prepare(`SELECT doc FROM jobs WHERE project=?
        AND status IN ('queued','running','succeeded')
        AND (? IS NULL OR json_extract(doc,'$.revision')=?)
        AND json_extract(doc,'$.input')=? ORDER BY created DESC,rowid DESC LIMIT 1`)
        .get(project.id, revision, revision, JSON.stringify(input)) as Row | undefined;
      if (row) {
        const cached = read(row);
        if (cached.status !== "succeeded") return cached;
        const result = cached.result;
        const ok = result && await this.cas.verifyDerivative(result.blob);
        const thumb = result?.worker?.thumbnail;
        const imageOK = !thumb || await this.cas.verifyDerivative(thumb);
        this.store.workspace(project.id, project.version);
        if (ok && imageOK) return cached;
        this.save({ ...cached, status: "failed", step: "缓存失效", error: "任务产物缺失或损坏", result: undefined });
      }
      return this.enqueue(project, input);
    });
  }

  private enqueue(project: Project, input: JobInput) {
    if (this.closed) editorFailure("CANCELLED", "后台队列已关闭");
    if (input.kind === "export" || input.kind === "preview") {
      if (!project.timeline.frames) editorFailure("WORKFLOW_STATE", "请先添加时间线内容");
      const range = input.kind === "export" ? input.options.range : input.range;
      if (range && range.end > project.timeline.frames) editorFailure("INVALID_ARGUMENT", "超出当前时间线");
    }
    const now = Date.now();
    const job: Job = {
      id: randomUUID(), project: project.id, branch: project.activeBranch, version: project.version,
      revision: project.revision, input, createdAt: now, updatedAt: now,
      label: input.kind === "worker" ? input.worker.label
        : { export: "导出成片", preview: "渲染预览", proxy: "生成代理", document: "导出文件" }[input.kind],
      status: "queued", step: "排队中",
    };
    const review = project.selfReview === "refine" ? "自审未通过" : project.selfReview === "watch" ? "自审尚未完成" : "";
    if (input.kind === "document") {
      if (input.command.id === "captions.export" && !project.captionCount)
        editorFailure("INVALID_ARGUMENT", "当前序列没有可导出的字幕");
      const format = documentFormat(input.command);
      job.label = "导出 " + format.toUpperCase();
      job.status = "waiting";
      job.step = "等待导出审批";
      job.approval = {
        digest: digest(job), expiresAt: now + 24 * 3600_000,
        summary: [project.name, "v" + project.version, documentSubject(input.command), review,
          format === "fcproj" ? "仅工作站可下载副本" : "工作站和操作员可下载"].filter(Boolean).join(" · "),
      };
    }
    if (input.kind === "export") {
      const { format, range, frame, loudnessLufs, quality, captionSidecar } = input.options;
      if (format === "png") {
        if (frame === undefined || frame >= project.timeline.frames) editorFailure("INVALID_ARGUMENT", "帧编号超出时间线");
        input.options.depth ??= 16;
        job.label = "导出单帧";
      }
      if (captionSidecar && !project.captionCount) editorFailure("INVALID_ARGUMENT", "当前序列没有可导出的字幕");
      const subtitles = project.captionCount && !audioExport(format);
      // Finalize the output decision before hashing the approval. Old queued
      // deliveries retain the caption policy with which they were approved.
      if (subtitles) input.options.burnCaptions ??= true;
      const span = frame !== undefined ? "第 " + frame + " 帧"
        : range ? range.start + "–" + (range.end - 1) + " 帧" : "整个序列";
      job.status = "waiting";
      job.step = "等待导出审批";
      job.approval = {
        digest: digest(job), expiresAt: now + 24 * 3600_000,
        summary: [project.name, "v" + project.version, span, format === "png" ? "PNG · " + input.options.depth + " 位" : format,
          quality !== undefined ? "质量 " + quality : "", loudnessLufs !== undefined ? loudnessLufs + " LUFS" : "",
          subtitles ? input.options.burnCaptions ? "嵌入字幕" : "不嵌入字幕" : "",
          captionSidecar ? "另存首条字幕轨 " + captionSidecar.toUpperCase() : "",
          review,
          "写入本机成片库"].filter(Boolean).join(" · "),
      };
    }
    if (input.kind === "worker" && input.worker.scope === "cloud") {
      const { worker, request } = input;
      const name = project.assets.find(a => a.id === request.asset)?.name;
      const span = "range" in request ? request.range.start + "–" + (request.range.end - 1) + " 帧" : "整段音频";
      const refs = "references" in request ? request.references ?? [] : [];
      const stills = refs.slice(0, 4).map(r => project.assets.find(a => a.id === r.asset)?.name);
      const extra = "maskJob" in request ? "、掩码与提示词" +
        (refs.length ? "、" + refs.length + " 张参考帧（" + stills.join("、") + (refs.length > 4 ? "等" : "") + "）" : "")
        : request.task === "segment" ? "与标注" : "";
      job.status = "waiting";
      job.step = "等待外发审批";
      job.approval = {
        digest: digest(job), expiresAt: now + 30 * 60_000,
        summary: [project.name, "v" + project.version, "发送 " + name + " 的" + span + extra,
          worker.label, "接收方 " + worker.destination, worker.cost ?? "可能产生费用"].join(" · "),
      };
    }
    const saved = this.save(job);
    if (saved.status === "waiting") this.armDeadline();
    this.schedule();
    return saved;
  }

  approve(id: string, expected: string, allow: boolean) {
    const job = this.get(id);
    const approval = job.approval;
    if (allow && approval && approval.decidedAt === undefined) {
      if (job.status === "cancelled") this.store.workspace(job.project, job.version);
      if (job.status === "rejected" && Date.now() >= approval.expiresAt)
        editorFailure("APPROVAL_EXPIRED", "审批已过期");
    }
    if (job.status !== "waiting" || !approval) editorFailure("APPROVAL_CONSUMED", "审批不在等待状态");
    if (expected !== approval.digest || digest(job) !== expected)
      editorFailure("INVALID_ARGUMENT", "审批与实际任务不一致");
    if (allow) {
      if (Date.now() >= approval.expiresAt) {
        this.save({ ...job, status: "rejected", step: "审批已过期" });
        editorFailure("APPROVAL_EXPIRED", "审批已过期");
      }
      const w = this.store.workspace(job.project, job.version);
      if (active(w).head !== job.revision || active(w).id !== job.branch)
        editorFailure("REVISION_CONFLICT", "请针对当前版本重新发起审批");
    }
    const next = this.save({
      ...job, status: allow ? "queued" : "rejected", step: allow ? "已批准，排队中" : "已拒绝",
      approval: { ...approval, decidedAt: Date.now(), granted: allow },
    });
    this.armDeadline();
    this.schedule();
    return next;
  }

  cancel(id: string) {
    const job = this.get(id);
    if (terminal(job.status)) return job;
    if (this.running?.id === id) this.running.controller.abort();
    const cancelled = this.save({ ...job, status: "cancelled", step: "已取消" });
    if (job.status === "waiting") this.armDeadline();
    return cancelled;
  }

  wait(id: string, signal?: AbortSignal): Promise<Job> {
    const current = this.get(id);
    if (terminal(current.status)) return Promise.resolve(current);
    return new Promise((resolve, reject) => {
      const abort = () => { off(); reject(new EditorError("CANCELLED", "已停止等待")); };
      const off = this.store.subscribe(event => {
        if (event.kind !== "job" || event.ref !== id || !event.status || !terminal(event.status)) return;
        off();
        signal?.removeEventListener("abort", abort);
        resolve(this.get(id));
      });
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private schedule() {
    queueMicrotask(() => {
      if (this.running || this.closed) return;
      const row = this.store.db.prepare("SELECT doc FROM jobs WHERE status='queued' ORDER BY created,rowid LIMIT 1").get() as Row | undefined;
      if (!row) return;
      const job = read(row);
      const controller = new AbortController();
      const done = Promise.resolve().then(() => this.process(job, controller.signal)).finally(() => {
        this.running = undefined;
        this.schedule();
      });
      this.running = { id: job.id, controller, done };
    });
  }

  private async process(job: Job, signal: AbortSignal) {
    if (signal.aborted) return;
    const update = (step: string) => {
      if (!signal.aborted) this.save({ ...job, status: "running", step });
    };
    try {
      if (needsApproval(job.input) && (!job.approval?.granted || job.approval.digest !== digest(job)))
        editorFailure("PERMISSION_DENIED", "缺少该版本的批准");
      update("准备素材");
      const result = await this.execute(job, signal, update);
      if (!signal.aborted) this.save({ ...job, status: "succeeded", step: "已完成", result });
    } catch (e) {
      if (!signal.aborted) this.save({
        ...job, status: "failed", step: "执行失败",
        error: e instanceof EditorError ? e.message : "后台任务失败，未发布结果",
      });
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.deadline);
    this.unsubscribe?.();
    this.running?.controller.abort();
    await this.requests.drain();
    await this.running?.done;
  }
}
