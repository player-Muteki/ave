/**
 * The Android review view of a native project.
 *
 * A phone reviews: it shows the version, how it differs from another version,
 * the evidence behind a change, and whether a candidate has gone stale. It does
 * not edit, and it never carries anything that would let it.
 *
 * Credentials, original media paths and account details are filtered out here
 * rather than at the screen, so a new screen cannot leak them by forgetting to.
 */
import {
  nativeV4Permitted,
  type NativeExportStatus,
  type NativeV4Method,
  type NativeV4Params,
  type NativeV4Result,
  type NativeStaleReport,
} from "@ave/contracts";

export type MobileRole = "viewer" | "operator";

export interface NativeRevisionView {
  readonly id: string;
  readonly parent: string | null;
  readonly contentHash: string;
  readonly label: string;
  readonly createdAt: number;
  readonly actor: "owner" | "operator" | "pi";
}

export interface NativeProjectView {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly activeBranch: string;
  readonly branches: readonly { id: string; name: string; head: string; fork: string | null }[];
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
  readonly stale?: boolean;
}

/** How two versions differ, as the phone shows it. */
export interface VersionDifference {
  readonly from: string;
  readonly to: string;
  readonly changed: readonly { id: string; kind: string; type: "add" | "remove" | "modify" }[];
  readonly totalFrames: number;
}

export interface NativeReviewState {
  readonly project?: NativeProjectView;
  readonly candidates: readonly NativeCandidateView[];
  readonly stale: ReadonlyMap<string, NativeStaleReport>;
  /** Persistent export requests and their approval state, re-read from the daemon. */
  readonly exports: readonly NativeExportStatus[];
  readonly error?: string;
  /** True when the view was rebuilt after a gap could not be filled. */
  readonly rebuilt: boolean;
}

export type NativeCall = <M extends NativeV4Method>(
  method: M,
  params: NativeV4Params<M>,
) => Promise<NativeV4Result<M>>;

const empty = (): NativeReviewState => ({ candidates: [], stale: new Map(), exports: [], rebuilt: false });

/**
 * A field that must never reach a phone screen or a log.
 *
 * This is a filter on the data, not on the rendering: a screen that forgets to
 * hide something cannot leak what was never handed to it.
 */
const SENSITIVE_KEY = /(?:path|file|dir|directory|folder|token|secret|credential|password|key|origin|url)$/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 32 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? "[已隐藏]" : redact(item, depth + 1);
  }
  return out;
}

export class NativeReview {
  private state: NativeReviewState = empty();
  private readonly listeners = new Set<(state: NativeReviewState) => void>();
  private epoch = 0;
  private lastSeq: number;
  private selected?: string;
  private refreshId = 0;

  /**
   * @param seq the daemon's global event sequence this view has already
   * applied (the persisted cursor), so events replayed after a restart at or
   * below it are redeliveries, not a gap.
   */
  constructor(private readonly call: NativeCall, private readonly role: MobileRole, seq = 0) {
    this.lastSeq = seq;
  }

  get snapshot(): NativeReviewState {
    return this.state;
  }

  subscribe(listener: (state: NativeReviewState) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private set(patch: Partial<NativeReviewState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener(this.state);
    }
  }

  /**
   * Call a native method, refusing anything this device's role may not do.
   *
   * The check is here as well as at the daemon. A phone that tried an
   * operation it is not allowed to do would be refused by the daemon anyway,
   * but it should never be sent at all.
   */
  private async invoke<M extends NativeV4Method>(method: M, params: NativeV4Params<M>): Promise<NativeV4Result<M>> {
    if (!nativeV4Permitted(this.role, method)) {
      throw new Error("当前设备仅可审片");
    }
    return this.call(method, params);
  }

  async select(projectId: string | undefined) {
    if (projectId === this.selected) return;
    this.selected = projectId;
    this.epoch++;
    // The sequence cursor is the daemon's global stream position, so it
    // survives a project switch; the refresh below already reflects everything
    // at or below it.
    this.set({ project: undefined, candidates: [], stale: new Map(), exports: [], error: undefined, rebuilt: false });
    if (projectId) await this.refresh(projectId);
  }

  /** Fetch the whole view, then filter anything sensitive out of it. */
  async refresh(targetId?: string): Promise<void> {
    const projectId = targetId ?? this.selected;
    if (!projectId) return;
    const epoch = this.epoch;
    const refresh = ++this.refreshId;
    const current = () => epoch === this.epoch && refresh === this.refreshId;
    try {
      const [project, candidates, exports] = await Promise.all([
        this.invoke("native.project.get", { project: projectId }),
        this.invoke("native.candidate.list", { project: projectId }),
        // Export state is persistent on the daemon, so the phone re-reads it on
        // every refresh instead of keeping a local copy that a restart loses.
        // Project events (including export approvals) trigger this refresh.
        nativeV4Permitted(this.role, "native.export.list")
          ? this.invoke("native.export.list", { project: projectId, offset: 0 })
          : Promise.resolve([] as NativeExportStatus[]),
      ]);
      if (!current()) return;
      const stale = new Map<string, NativeStaleReport>();
      for (const candidate of candidates) {
        if (candidate.status !== "open") continue;
        const report = await this.invoke("native.candidate.status", {
          project: projectId, candidate: candidate.id,
        });
        if (!current()) return;
        stale.set(candidate.id, report);
      }
      this.set({
        error: undefined,
        project: redact(project) as NativeProjectView,
        candidates: (redact(candidates) as readonly NativeCandidateView[]).map(candidate => ({
          ...candidate,
          stale: stale.get(candidate.id)?.stale,
        })),
        stale,
        exports: redact(exports) as readonly NativeExportStatus[],
      });
    } catch (error) {
      if (current()) {
        this.set({ error: error instanceof Error ? error.message : "同步失败" });
      }
    }
  }

  /**
   * Compare the working version with a candidate.
   *
   * The phone shows which objects changed, never the media behind them: a
   * review device does not need the source path to judge a cut.
   */
  async difference(candidateId: string): Promise<VersionDifference | undefined> {
    const project = this.state.project;
    if (!project) return undefined;
    const report = this.state.stale.get(candidateId);
    const candidate = this.state.candidates.find(item => item.id === candidateId);
    if (!report || !candidate) return undefined;
    const changed = [
      ...report.candidateChanges.map(object => ({ id: object.id, kind: "object", type: "modify" as const })),
      ...report.conflicts.map(id => ({ id, kind: "conflict", type: "modify" as const })),
    ];
    return { from: report.workingRevision, to: candidate.head, changed, totalFrames: 0 };
  }

  /**
   * Apply one event from the daemon's global sequence.
   *
   * The cursor advances on every event, including other projects', so
   * interleaved traffic never looks like a gap. A redelivery changes nothing.
   * A gap cannot be refilled at this layer, so the whole view is re-fetched
   * and flagged as rebuilt; the next event applied in order proves the view
   * current and clears the flag.
   */
  async event(seq: number, projectId: string): Promise<void> {
    if (seq <= this.lastSeq) return; // A redelivery. Already applied.
    const gap = seq > this.lastSeq + 1;
    this.lastSeq = seq;
    if (gap) {
      this.set({ rebuilt: true });
      await this.refresh();
      return;
    }
    if (this.state.rebuilt) this.set({ rebuilt: false });
    if (this.selected !== projectId) return;
    await this.refresh();
  }
}

/** Everything a phone screen may show, with sensitive fields already removed. */
export function safeForDisplay(state: NativeReviewState) {
  return {
    project: state.project ? {
      id: state.project.id,
      name: state.project.name,
      version: state.project.version,
      revision: state.project.revision.id,
      label: state.project.revision.label,
      actor: state.project.revision.actor,
    } : undefined,
    candidates: state.candidates.map(candidate => ({
      id: candidate.id,
      name: candidate.name,
      status: candidate.status,
      stale: candidate.stale ?? false,
    })),
    exports: (state.exports ?? []).map(item => ({
      digest: item.digest,
      summary: item.summary,
      state: item.state,
      revision: item.revision,
      frames: item.frames,
      expiresAt: item.expiresAt,
      result: item.result ? {
        bytes: item.result.blob.bytes,
        mediaType: item.result.blob.mediaType,
        sha256: item.result.blob.sha256,
      } : undefined,
    })),
    rebuilt: state.rebuilt,
    error: state.error,
  };
}
