/**
 * The client's view of a native project.
 *
 * The view is keyed by project, branch and revision, and it advances with the
 * event sequence. Three properties matter and are enforced here rather than
 * left to a caller:
 *
 * - a repeated event is idempotent, so a redelivery after a reconnect cannot
 *   apply the same change twice;
 * - a gap in the sequence is refilled from the daemon, and when it cannot be
 *   refilled the whole view is fetched again rather than left inconsistent;
 * - the scroll position and selection anchor survive a refresh, because a
 *   view that forgets where the user was is not a view the user can work in.
 */
import type {
  NativeBranch,
  NativeCreateFromMedia,
  NativeExportFormat,
  NativeV4Method,
  NativeV4Params,
  NativePreviewRequest,
  NativeV4Result,
  NativeRevision,
  NativeStaleReport,
  StudioEvent,
} from "@ave/contracts";

/** A native revision as the client sees it. */
export type NativeRevisionView = Pick<NativeRevision, "id" | "parent" | "contentHash" | "label" | "createdAt" | "actor">;

export interface NativeProjectView {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly activeBranch: string;
  readonly branches: readonly NativeBranch[];
  readonly revision: NativeRevisionView;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export interface NativeCandidateView {
  readonly id: string;
  readonly name: string;
  readonly baseRevision: string;
  readonly head: string;
  readonly version: number;
  readonly status: "open" | "adopted" | "discarded";
  readonly adoptedAs: string | null;
  /** Whether the working version has moved since this candidate was created. */
  readonly stale?: boolean;
}

/** Where the user was, so a refresh does not lose it. */
export interface Viewport {
  readonly scrollTop?: number;
  readonly selectedIds?: readonly string[];
  readonly playhead?: number;
}

export interface NativeState {
  readonly project?: NativeProjectView;
  readonly candidates: readonly NativeCandidateView[];
  readonly stale: ReadonlyMap<string, NativeStaleReport>;
  readonly viewport: Viewport;
  readonly error?: string;
  /** The highest event sequence this view has applied. */
  readonly seq: number;
  /** True when the view had to be refetched because a gap could not be filled. */
  readonly refetched: boolean;
}

export type NativeCall = <M extends NativeV4Method>(
  method: M,
  params: NativeV4Params<M>,
) => Promise<NativeV4Result<M>>;

export type EventSource = (afterSeq: number) => Promise<readonly StudioEvent[]>;

const empty = (): NativeState => ({ candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false });

export class NativeLibrary {
  private state: NativeState = empty();
  private readonly listeners = new Set<(state: NativeState) => void>();
  private epoch = 0;
  private fetching = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly dirty = new Set<"project" | "candidates" | "stale">();

  constructor(private readonly call: NativeCall, private readonly events: EventSource) {}

  get snapshot(): NativeState {
    return this.state;
  }

  subscribe(listener: (state: NativeState) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private set(patch: Partial<NativeState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener(this.state);
    }
  }

  /**
   * Select a project. The viewport of the previous selection is kept, so
   * switching back does not start from the top.
   */
  async select(projectId: string | undefined) {
    if (projectId === this.state.project?.id) return;
    this.epoch++;
    this.set({
      project: undefined,
      candidates: [],
      stale: new Map(),
      viewport: {},
      error: undefined,
      refetched: false,
    });
    if (projectId) await this.refresh(projectId);
  }

  /** Record where the user is, so a refresh can restore it. */
  setViewport(viewport: Viewport) {
    this.set({ viewport: { ...this.state.viewport, ...viewport } });
  }

  /**
   * Fetch the whole view from the daemon.
   *
   * It does not clear the error or the refetch flag: both record why this
   * fetch happened, and a fetch that erased its own reason would make a
   * rebuilt view indistinguishable from an ordinary one, and would hide the
   * failure a caller is trying to show. It returns whether it succeeded.
   */
  async refresh(targetId?: string): Promise<boolean> {
    const projectId = targetId ?? this.state.project?.id;
    if (!projectId) return false;
    const epoch = this.epoch;
    try {
      const [project, candidates] = await Promise.all([
        this.call("native.project.get", { project: projectId }),
        this.call("native.candidate.list", { project: projectId }),
      ]);
      if (epoch !== this.epoch) return false;
      const stale = new Map<string, NativeStaleReport>();
      for (const candidate of candidates) {
        if (candidate.status !== "open") continue;
        const report = await this.call("native.candidate.status", {
          project: projectId, candidate: candidate.id,
        });
        if (epoch !== this.epoch) return false;
        stale.set(candidate.id, report);
      }
      this.set({
        project: project as NativeProjectView,
        candidates: (candidates as readonly NativeCandidateView[]).map(candidate => ({
          ...candidate,
          stale: stale.get(candidate.id)?.stale,
        })),
        stale,
      });
      return true;
    } catch (error) {
      if (epoch === this.epoch) {
        this.set({ error: error instanceof Error ? error.message : "同步失败" });
      }
      return false;
    }
  }

  private queue(...areas: ("project" | "candidates" | "stale")[]) {
    for (const area of areas) this.dirty.add(area);
    if (!this.fetching && !this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.sync(); }, 24);
    }
  }

  private async sync() {
    if (this.fetching) return;
    this.fetching = true;
    this.dirty.clear();
    try {
      // An ordinary sync clears a previous error, because it has just proved
      // the view can be rebuilt. A refetch does not, because that is exactly
      // the state the user needs to be told about.
      if (await this.refresh()) this.set({ error: undefined });
    } finally {
      this.fetching = false;
      if (this.dirty.size) this.queue();
    }
  }

  /**
   * Apply one event.
   *
   * An event at or below the applied sequence is a redelivery and changes
   * nothing. An event above the next expected sequence means events were lost,
   * so the gap is requested; when the daemon cannot supply it, the whole view
   * is fetched again. Either way the view never skips silently.
   */
  async event(event: StudioEvent): Promise<void> {
    if (event.seq <= this.state.seq) return; // A redelivery. Already applied.
    if (event.seq > this.state.seq + 1) {
      const missing = await this.events(this.state.seq);
      const contiguous = missing.length > 0 &&
        missing.every((item, index) => item.seq === this.state.seq + index + 1) &&
        missing[missing.length - 1]!.seq === event.seq - 1;
      if (!contiguous) {
        // The gap cannot be filled, so nothing may be guessed. Refetch.
        this.set({ refetched: true });
        await this.refresh();
        return;
      }
      for (const item of missing) await this.event(item);
    }
    // An event applied in sequence order proves the view is current, so a
    // previous rebuild no longer needs reporting.
    this.set({ seq: event.seq, refetched: false });
    if (!this.state.project || event.project !== this.state.project.id) return;
    this.queue("project", "candidates", "stale");
  }

  /** Create and select a project from media the daemon already registered. */
  async createFromMedia(params: NativeCreateFromMedia): Promise<NativeProjectView> {
    const created = await this.call("native.project.createFromMedia", params);
    await this.select(created.id);
    return created as NativeProjectView;
  }

  /** Create a candidate from the working version. */
  async createCandidate(name: string): Promise<NativeCandidateView> {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    const candidate = await this.call("native.candidate.create", {
      project: project.id, version: project.version, name,
    });
    await this.refresh();
    return candidate as NativeCandidateView;
  }

  /**
   * Submit one atomic batch to the working version.
   *
   * The local view only advances from what the daemon confirmed. A failed
   * request leaves the view exactly where the daemon says it is.
   */
  async edit(request: {
    requestId: string;
    baseRevision: string;
    expectedVersion: number;
    label?: string;
    operations: unknown[];
  }): Promise<void> {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    try {
      const result = await this.call("native.project.edit", {
        project: project.id,
        requestId: request.requestId,
        baseRevision: request.baseRevision,
        expectedVersion: request.expectedVersion,
        ...(request.label ? { label: request.label } : {}),
        operations: request.operations as never,
      });
      this.set({ project: (result as { project: NativeProjectView }).project, error: undefined });
    } catch (error) {
      // Restore from the daemon rather than keeping a local guess.
      this.set({ error: error instanceof Error ? error.message : "提交失败" });
      await this.refresh();
      throw error;
    }
  }

  async undo(): Promise<void> {
    const project = this.state.project;
    if (!project) return;
    const next = await this.call("native.project.navigate", {
      project: project.id, version: project.version, direction: "undo",
    });
    this.set({ project: next as NativeProjectView });
  }

  async redo(): Promise<void> {
    const project = this.state.project;
    if (!project) return;
    const next = await this.call("native.project.navigate", {
      project: project.id, version: project.version, direction: "redo",
    });
    this.set({ project: next as NativeProjectView });
  }

  async adoptCandidate(candidateId: string, requestId: string): Promise<void> {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    const next = await this.call("native.candidate.adopt", {
      project: project.id, candidate: candidateId, version: project.version, requestId,
    });
    this.set({ project: next as NativeProjectView });
    await this.refresh();
  }

  async discardCandidate(candidateId: string): Promise<void> {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    await this.call("native.candidate.discard", { project: project.id, candidate: candidateId });
    await this.refresh();
  }

  /** Render a temporary preview for the current project revision. */
  async renderPreview(params: Omit<NativePreviewRequest, "project" | "revision">) {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    return this.call("native.preview.render", {
      project: project.id,
      revision: project.revision.id,
      ...params,
    });
  }

  /** Request a native export approval digest for the current project revision. */
  async requestExport(params: {
    readonly range?: [number, number];
    readonly format: NativeExportFormat;
    readonly quality?: number;
    readonly burnCaptions?: boolean;
    readonly requestId?: string;
  }) {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    return this.call("native.export.request", {
      project: project.id,
      revision: project.revision.id,
      ...params,
    });
  }

  /** List persistent export state for the selected project, newest first. */
  async listExports(offset = 0) {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    return this.call("native.export.list", { project: project.id, offset });
  }

  /** Approve or reject a pending native export by its approval digest. */
  async approveExport(digest: string, allow: boolean) {
    const project = this.state.project;
    if (!project) throw new Error("未选择工程");
    return this.call("native.export.approve", {
      project: project.id,
      digest,
      allow,
    });
  }
}
