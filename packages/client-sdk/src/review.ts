import {
  isStill, ticksPerSecond, type FrameRange, type Project, type ProjectRow, type Rate, type Job, type JobStatus,
  type QualityReport, type Review, type ChatMessage, type Conversation, type StudioEvent, type Decision, type Params, type Result,
} from "@ave/contracts";

export const toSeconds = (frame: number, rate: Rate) => frame * rate.den / rate.num;
export const toFrame = (seconds: number, rate: Rate) => Math.max(0, Math.round(seconds * rate.num / rate.den));
export const versionOf = (p: Project) => ({ project: p.id, version: p.version });

/** Only for seeking a player, never for timestamps in the project. Chromium
 * truncates seeks to microseconds and Expo on Android truncates to milliseconds.
 * Chromium can round down twice when converting back to its media clock.
 * Leave three microseconds of clearance, including floating point round-off. */
export function seekSeconds(seconds: number, scale: 1000 | 1_000_000 = 1_000_000) {
  return seconds <= 0 ? 0 : Math.ceil(seconds * scale) / scale + 3e-6;
}

export type ReviewEvidence = Pick<Review, "id" | "thumbnail" | "frames"> & Partial<Pick<Review, "revision" | "notes">>;

/** Only link a frame to a timeline when we have the corresponding revision.
 * Equal JPEGs are common when the editing pass changes only the soundtrack. */
export function reviewEvidence(message: ChatMessage, reviews: Review[]): ReviewEvidence | undefined {
  if (message.kind !== "review") return;
  const { turn, thumbnail, reviewId, frames } = message;
  if (reviewId) {
    const row = reviews.find(r => r.id === reviewId);
    if (row) return row.turn === turn && (!thumbnail || thumbnail.sha256 === row.thumbnail.sha256) ? row : undefined;
    // Reviews and messages paginate independently. The message can still show the image.
    if (thumbnail && frames) return { id: reviewId, thumbnail, frames };
    return;
  }
  if (!thumbnail) return;
  const legacy = reviews.filter(r => r.turn === turn && r.thumbnail.sha256 === thumbnail.sha256);
  if (legacy.length === 1) return legacy[0];
}

export function qualityDetails(report: QualityReport) {
  const { width, height, duration, streams, decodedFrames } = report;
  if (report.still) return {
    summary: "解码复查 · PNG · 第 " + report.still.frame + " 帧 · " + width + "×" + height + " · " + report.still.depth + " 位",
    lines: [],
  };
  const summary = ["解码复查", streams + " 路流", width && height && width + "×" + height,
    decodedFrames && decodedFrames + " 帧", duration.toFixed(3) + " 秒"].filter(Boolean).join(" · ");
  const count = { video: 0, audio: 0 };
  const lines = (report.timing ?? []).map(t => {
    const label = (t.type === "video" ? "视频 " : "音频 ") + ++count[t.type];
    const units = t.type === "video" ? t.frames + " 帧" : t.samples + " 采样";
    const span = t.start.toFixed(3) + "–" + t.end.toFixed(3) + " 秒";
    return [label, t.codec?.toUpperCase(), units, span, "最大偏差 " + (t.maxDrift * 1000).toFixed(3) + " ms"]
      .filter(Boolean).join(" · ");
  });
  if (report.loudness) {
    const { integratedLufs, truePeakDbtp, targetLufs } = report.loudness;
    lines.push([
      integratedLufs === null ? "无有效响度读数" : "综合响度 " + integratedLufs.toFixed(1) + " LUFS",
      targetLufs !== undefined && "目标 " + targetLufs.toFixed(1) + " LUFS",
      truePeakDbtp !== null && "真峰值 " + truePeakDbtp.toFixed(1) + " dBTP",
      truePeakDbtp !== null && truePeakDbtp > 0 && "请检查削波",
    ].filter(Boolean).join(" · "));
  }
  return { summary, lines };
}

/** Non-drop timecode with an integer frame field. Never seek using a rounded display rate. */
export function timecode(frame: number, rate: Rate) {
  const fps = Math.max(1, Math.round(rate.num / rate.den));
  const s = Math.floor(frame / fps);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frame % fps]
    .map(n => String(n).padStart(2, "0")).join(":");
}

export function sourceAt(p: Project, frame: number) {
  const { timeline, assets } = p;
  const kind = timeline.tracks.some(t => t.kind === "video" && t.clips.length) ? "video" : "audio";
  const solo = timeline.tracks.some(t => t.kind === kind && t.solo);
  for (const track of [...timeline.tracks].reverse()) {
    if (track.muted || track.kind !== kind || track.enabled === false || (solo && !track.solo)) continue;
    const clip = track.clips.find(c => c.enabled && c.start <= frame && c.end > frame);
    if (!clip) continue;
    const item = clip.sourceItem ?? clip.item;
    const asset = assets.find(a => a.item === item || a.aliases?.includes(item));
    if (!asset) continue;
    if (isStill(asset)) return { asset, clip, seconds: 0 };
    if (clip.variable) return;
    const delta = toSeconds(frame - clip.start, timeline.fps) * clip.speed;
    const step = toSeconds(1, timeline.fps) * clip.speed;
    const seconds = clip.reverse ? clip.sourceOut / ticksPerSecond - step - delta : clip.sourceIn / ticksPerSecond + delta;
    return { asset, clip, seconds: Math.max(0, seconds) };
  }
}

function currentPreview(p: Project, jobs: Job[]) {
  return jobs.find(j => j.project === p.id && j.revision === p.revision && j.input.kind === "preview" &&
    (!p.captionCount || j.input.burnCaptions) && !j.input.range && !["failed", "rejected", "cancelled"].includes(j.status));
}

function regionalPreviews(p: Project, jobs: Job[]) {
  return jobs.flatMap(job => {
    const range = job.input.kind === "preview" && (!p.captionCount || job.input.burnCaptions) && job.input.range;
    if (!range || job.project !== p.id || job.revision !== p.revision || job.status !== "succeeded" ||
        range.end > p.timeline.frames || job.result?.qa?.decodedFrames !== range.end - range.start) return [];
    return [{ job, range }];
  });
}

/** Program frames are absolute. The media clock for a local render starts
 * at zero. Keep a playing region stable when another job finishes. */
export function previewAt(p: Project, jobs: Job[], frame: number, playing?: string) {
  const full = currentPreview(p, jobs);
  const regions = regionalPreviews(p, jobs);
  const covering = regions.filter(({ range }) => frame >= range.start && frame < range.end);
  const part = covering.find(({ job }) => job.id === playing) ??
    (full?.status === "succeeded" ? undefined : covering[0]);
  const seconds = toSeconds(frame - (part?.range.start ?? 0), p.timeline.fps);
  return { job: part?.job ?? full, range: part?.range, seconds, full, regions };
}

export function previewFrame(p: Project, seconds: number, range?: FrameRange) {
  const end = range?.end ?? p.timeline.frames;
  const absolute = (range?.start ?? 0) + toFrame(seconds, p.timeline.fps);
  return Math.max(0, Math.min(end - 1, absolute));
}

export const selfReviewText: Record<NonNullable<Project["selfReview"]>, string> = {
  watch: "待自审", refine: "自审未通过", pass: "自审通过",
};

export const statusText: Record<JobStatus, string> = {
  running: "运行中", waiting: "等待输入", queued: "排队中", succeeded: "已完成",
  failed: "失败", rejected: "已驳回", cancelled: "已停止",
};

export interface LibraryState {
  rows: ProjectRow[];
  selected?: string;
  project?: Project;
  conversation: Conversation;
  jobs: Job[];
  reviews: Review[];
  decision: Decision | null;
  moreRows: boolean;
  moreJobs: boolean;
  moreReviews: boolean;
  loaded: boolean;
  error?: string;
}

const empty = () => ({
  conversation: { turn: null, more: false, messages: [] }, jobs: [], reviews: [], decision: null, moreJobs: false, moreReviews: false,
});
type ReadMethod = "project.list" | "project.get" | "chat.page" | "job.list" | "job.get" | "review.list" | "review.current";
type Query = <M extends ReadMethod>(method: M, params: Params<M>) => Promise<Result<M>>;
type Area = "rows" | "project" | "chat" | "jobs" | "reviews";
function merge<T extends { id: string }>(next: T[], old: T[]) {
  const ids = new Set(next.map(v => v.id));
  return [...next, ...old.filter(v => !ids.has(v.id))];
}

/** Shared read model for both clients. Only an initial sync, a user action or a
 * journal event can request data. A token burst queues at most one trailing fetch. */
export class Library {
  private state: LibraryState = { rows: [], moreRows: false, loaded: false, ...empty() };
  private readonly listeners = new Set<() => void>();
  private readonly dirty = new Set<Area>();
  private readonly changedJobs = new Set<string>();
  private jobCount = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private fetching = false;
  private active = false;
  private epoch = 0;
  constructor(private readonly call: Query, private autoSelect = true) {}

  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private set(change: Partial<LibraryState>) {
    if (change.jobs?.length === 0) {
      this.jobCount = 0;
      this.changedJobs.clear();
    }
    this.state = { ...this.state, ...change };
    for (const next of this.listeners) next();
  }

  open() {
    this.active = true;
    this.refresh();
  }
  pause() {
    this.active = false;
    ++this.epoch;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty.clear();
  }
  refresh() {
    for (const job of this.state.jobs.slice(100))
      if (job.status === "running" || job.status === "queued" || job.status === "waiting") this.changedJobs.add(job.id);
    this.queue("rows", "project", "jobs", "chat", "reviews");
  }

  // A validated cache hit has no new progress event and can be older than
  // every job on screen. Keep these replies after the contiguous pages.
  includeJob(job: Job) {
    const { selected, jobs } = this.state;
    if (job.project !== selected || jobs.some(j => j.id === job.id)) return;
    this.set({ jobs: [...jobs, job] });
  }
  adopt(project: Project) {
    ++this.epoch;
    const old = this.state.project;
    const switched = project.activeBranch !== old?.activeBranch;
    this.set({ ...(switched ? empty() : {}), selected: project.id, project, error: undefined,
      decision: switched || old?.revision !== project.revision ? null : this.state.decision });
    this.refresh();
  }
  select(id?: string) {
    if (id !== this.state.selected) {
      ++this.epoch;
      this.set({ selected: id, project: undefined, error: undefined, ...empty() });
    }
    this.refresh();
  }
  event = (e: StudioEvent) => {
    if (!this.active || e.kind === "devices") return;
    if (e.kind === "project" || e.status) this.queue("rows");
    if (e.project !== this.state.selected) return;
    if (e.kind === "project") this.queue("project", "reviews", "jobs");
    if (e.kind === "job") {
      if (this.state.jobs.some(j => j.id === e.ref)) this.changedJobs.add(e.ref);
      this.queue("jobs");
    }
    if (e.kind === "review") this.queue("project", "reviews");
    if (e.kind === "conversation" && e.branch === this.state.project?.activeBranch) this.queue("chat");
  };
  private queue(...areas: Area[]) {
    if (!this.active) return;
    for (const area of areas) this.dirty.add(area);
    if (!this.fetching && !this.timer && this.dirty.size)
      this.timer = setTimeout(() => { this.timer = undefined; void this.sync(); }, 24);
  }
  private async sync() {
    const epoch = this.epoch;
    this.fetching = true;
    const dirty = new Set(this.dirty);
    const changedJobs = [...this.changedJobs];
    this.changedJobs.clear();
    this.dirty.clear();
    try {
      if (dirty.has("rows")) {
        const rows = await this.call("project.list", {});
        if (epoch !== this.epoch) return;
        this.set({
          rows: this.state.rows.length > 100 ? merge(rows, this.state.rows) : rows, loaded: true,
          moreRows: this.state.rows.length > 100 ? this.state.moreRows : rows.length === 100,
          selected: this.state.selected ?? (this.autoSelect ? rows[0]?.id : undefined),
        });
      }
      const { selected, project: old } = this.state;
      if (!selected) { this.set({ error: undefined }); return; }
      const p = !old || dirty.has("project") ? await this.call("project.get", { project: selected }) : old;
      if (epoch !== this.epoch) return;
      const branch = old?.activeBranch !== p.activeBranch;
      const ref = { project: selected }, thread = { ...ref, branch: p.activeBranch };
      const [jobs, conversation, reviews, decision] = await Promise.all([
        dirty.has("jobs") || branch ? this.call("job.list", ref) : undefined,
        dirty.has("chat") || branch ? this.call("chat.page", thread) : undefined,
        dirty.has("reviews") || branch ? this.call("review.list", thread) : undefined,
        dirty.has("reviews") || branch ? this.call("review.current", ref) : undefined,
      ]);
      if (epoch !== this.epoch) return;
      const change: Partial<LibraryState> = { project: p, error: undefined };
      if (jobs) {
        const updated = new Map<string, Job>();
        for (const job of changedJobs) {
          if (jobs.some(j => j.id === job)) continue;
          const detail = await this.call("job.get", { job });
          if (epoch !== this.epoch) return;
          if (detail.project === selected) updated.set(job, detail);
        }
        const paged = this.jobCount > 100;
        const current = this.state.jobs.map(j => updated.get(j.id) ?? j);
        const ordered = paged ? merge(jobs, current.slice(0, this.jobCount)) : jobs;
        change.jobs = merge(ordered, current.slice(this.jobCount));
        this.jobCount = ordered.length;
        change.moreJobs = paged ? this.state.moreJobs : jobs.length === 100;
      }
      if (conversation) {
        const old = this.state.conversation;
        change.conversation = !branch && old.messages.length > 60
          ? { ...conversation, messages: merge([...conversation.messages].reverse(), [...old.messages].reverse()).reverse(), more: old.more }
          : conversation;
      }
      if (reviews) {
        const paged = !branch && this.state.reviews.length > 100;
        change.reviews = paged ? merge(reviews, this.state.reviews) : reviews;
        change.moreReviews = paged ? this.state.moreReviews : reviews.length === 100;
        change.decision = decision ?? null;
      }
      this.set(change);
    } catch (error) {
      if (epoch === this.epoch) this.set({ error: error instanceof Error ? error.message : "同步失败" });
    } finally { this.fetching = false; this.queue(); }
  }

  async more(area: "rows" | "jobs" | "reviews" | "chat") {
    const { project: p, conversation, rows, reviews } = this.state;
    const epoch = this.epoch;
    if (area === "rows") {
      const page = await this.call("project.list", { offset: rows.length });
      if (epoch === this.epoch) this.set({ rows: merge(this.state.rows, page), moreRows: page.length === 100 });
    } else if (p) {
      const ref = { project: p.id, branch: p.activeBranch };
      const current = () => epoch === this.epoch && p.activeBranch === this.state.project?.activeBranch;
      if (area === "chat") {
        const page = await this.call("chat.page", { ...ref, before: conversation.messages[0]?.id });
        if (current()) this.set({ conversation: { ...this.state.conversation,
          messages: merge(page.messages, this.state.conversation.messages), more: page.more } });
      } else if (area === "jobs") {
        const page = await this.call("job.list", { project: p.id, offset: this.jobCount });
        if (!current()) return;
        const history = merge(this.state.jobs.slice(0, this.jobCount), page);
        const combined = merge(history, this.state.jobs.slice(this.jobCount));
        this.jobCount = history.length;
        this.set({ jobs: combined, moreJobs: page.length === 100 });
      } else {
        const page = await this.call("review.list", { ...ref, offset: reviews.length });
        if (current()) this.set({ reviews: merge(this.state.reviews, page), moreReviews: page.length === 100 });
      }
    }
  }
}
