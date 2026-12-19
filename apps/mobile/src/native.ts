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
  nativePermitted,
  type NativeMethod,
  type NativeParams,
  type NativeResult,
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
  readonly error?: string;
  /** True when the view was rebuilt after a gap could not be filled. */
  readonly rebuilt: boolean;
}

export type NativeCall = <M extends NativeMethod>(
  method: M,
  params: NativeParams<M>,
) => Promise<NativeResult<M>>;

const empty = (): NativeReviewState => ({ candidates: [], stale: new Map(), rebuilt: false });

/**
 * A field that must never reach a phone screen or a log.
 *
 * This is a filter on the data, not on the rendering: a screen that forgets to
 * hide something cannot leak what was never handed to it.
 */
const SENSITIVE_KEY = /(?:path|file|dir|folder|token|secret|credential|password|key|origin|url)$/i;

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
  private lastSeq = 0;

  constructor(private readonly call: NativeCall, private readonly role: MobileRole) {}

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
  private async invoke<M extends NativeMethod>(method: M, params: NativeParams<M>): Promise<NativeResult<M>> {
    if (!nativePermitted(this.role, method)) {
      throw new Error("当前设备仅可审片");
    }
    return this.call(method, params);
  }

  async select(projectId: string | undefined) {
    if (projectId === this.state.project?.id) return;
    this.epoch++;
    this.lastSeq = 0;
    this.set({ project: undefined, candidates: [], stale: new Map(), error: undefined, rebuilt: false });
    if (projectId) await this.refresh(projectId);
  }

  /** Fetch the whole view, then filter anything sensitive out of it. */
  async refresh(targetId?: string): Promise<void> {
    const projectId = targetId ?? this.state.project?.id;
    if (!projectId) return;
    const epoch = this.epoch;
    try {
      const [project, candidates] = await Promise.all([
        this.invoke("native.project.get", { project: projectId }),
        this.invoke("native.candidate.list", { project: projectId }),
      ]);
      if (epoch !== this.epoch) return;
      const stale = new Map<string, NativeStaleReport>();
      for (const candidate of candidates) {
        if (candidate.status !== "open") continue;
        const report = await this.invoke("native.candidate.status", {
          project: projectId, candidate: candidate.id,
        });
        if (epoch !== this.epoch) return;
        stale.set(candidate.id, report);
      }
      this.set({
        project: redact(project) as NativeProjectView,
        candidates: (redact(candidates) as readonly NativeCandidateView[]).map(candidate => ({
          ...candidate,
          stale: stale.get(candidate.id)?.stale,
        })),
        stale,
      });
    } catch (error) {
      if (epoch === this.epoch) {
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
    if (!report) return undefined;
    const changed = [
      ...report.candidateChanges.map(object => ({ id: object.id, kind: "object", type: "modify" as const })),
      ...report.conflicts.map(id => ({ id, kind: "conflict", type: "modify" as const })),
    ];
    return { from: report.baseRevision, to: report.workingRevision, changed, totalFrames: 0 };
  }

  /** Apply an event. A repeated one changes nothing. */
  async event(seq: number, projectId: string): Promise<void> {
    // A redelivery after a reconnect must not trigger another fetch.
    if (this.state.project?.id !== projectId) return;
    if (seq <= this.lastSeq) return;
    this.lastSeq = seq;
    await this.refresh();
  }

  /** Mark that the view was rebuilt because a gap could not be filled. */
  markRebuilt() {
    this.set({ rebuilt: true });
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
    rebuilt: state.rebuilt,
    error: state.error,
  };
}
