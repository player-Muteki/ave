/**
 * A sidebar session backed by the daemon.
 *
 * The preview-only session keeps its own history in the browser and can never
 * affect the project. This one holds only what the user is doing right now: an
 * uncommitted gesture and the feedback for it. Everything else comes from the
 * version the daemon confirmed.
 *
 * A gesture shows locally while it is happening. Releasing it forms exactly
 * one request. When the request fails, the local state is dropped and the
 * view returns to the version the daemon says is current, so a failed edit
 * never leaves the sidebar showing something the project does not contain.
 *
 * The confirmed view is the project metadata plus the snapshot at exactly the
 * confirmed revision, fetched together: the sidebar never renders cues from
 * one revision next to the version of another, and after a successful edit it
 * reads the new snapshot from the daemon instead of keeping a local copy of
 * what it just sent.
 */
import { canonicalOperationId } from "./operations.js";

/** Operations this session can submit. Anything else stays preview-only. */
export const CONNECTED_OPERATIONS = new Set([
  "caption.move", "caption.edit", "caption.add", "clip.move", "clip.trim", "clip.split", "clip.delete",
]);

/**
 * Parse a snapshot JSON string into the caption view the sidebar renders.
 *
 * Cue ids and frame intervals are the project's own; the sidebar never
 * invents replacements. Anything that is not a well-formed .ave snapshot
 * fails closed instead of rendering a partial view.
 */
export function parseCaptionSnapshot(text) {
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    throw new Error("工程快照不是合法的 JSON");
  }
  if (snapshot?.format !== "ave" || snapshot?.schemaVersion !== 1 || !snapshot.sequence) {
    throw new Error("工程快照不是支持的 .ave 格式");
  }
  const [numerator, denominator] = snapshot.sequence.fps ?? [25, 1];
  const fps = numerator / denominator;
  if (!Number.isFinite(fps) || fps <= 0) throw new Error("工程帧率无效");
  const cues = [];
  for (const track of snapshot.sequence.tracks ?? []) {
    if (track?.kind !== "caption") continue;
    for (const cue of track.cues ?? []) {
      const [start, end] = cue?.frames ?? [];
      if (typeof cue?.id !== "string" || !cue.id ||
          !Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0 ||
          typeof cue.text !== "string" || !cue.text) {
        throw new Error("工程快照中有无法显示的字幕");
      }
      cues.push({ id: cue.id, trackId: track.id, frames: [start, end], text: cue.text, fontId: cue.fontId ?? "" });
    }
  }
  cues.sort((a, b) => a.frames[0] - b.frames[0] || a.frames[1] - b.frames[1]);
  const lastFrame = cues.reduce((most, cue) => Math.max(most, cue.frames[1]), 0);
  // At least one second of ruler, so a short first cue can still be dragged.
  const durationFrames = Math.max(lastFrame, Math.round(fps));
  return { snapshot, cues, fps, durationFrames, duration: durationFrames / fps };
}

const message = error => error instanceof Error ? error.message : "提交失败";

export function daemonSession(call, projectId) {
  const listeners = new Set();
  let state = {
    project: undefined,
    /** The version the daemon confirmed. The sidebar never shows anything else as committed. */
    confirmed: undefined,
    /** The snapshot at the confirmed revision, and the caption view derived from it. */
    snapshot: undefined,
    cues: undefined,
    fps: undefined,
    durationFrames: undefined,
    duration: undefined,
    /** The gesture in progress. Never persisted, never sent until it is released. */
    gesture: undefined,
    /** Local feedback for the gesture, in whole frames. */
    preview: undefined,
    submitting: false,
    error: undefined,
  };

  const set = patch => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  /**
   * Adopt a project view the daemon returned together with the snapshot at
   * its head revision, so the confirmed version and the confirmed cues always
   * describe the same revision.
   */
  async function publishConfirmed(project) {
    const text = await call("native.project.snapshot", { project: projectId, revision: project.revision.id });
    const parsed = parseCaptionSnapshot(text);
    set({
      project, confirmed: project,
      snapshot: parsed.snapshot, cues: parsed.cues, fps: parsed.fps,
      durationFrames: parsed.durationFrames, duration: parsed.duration,
      error: undefined,
    });
    return project;
  }

  /** Fetch the version the daemon says is current, with its snapshot. */
  async function refresh() {
    try {
      const project = await call("native.project.get", { project: projectId });
      return await publishConfirmed(project);
    } catch (error) {
      // Fail closed: keep the last confirmed view and say the sync failed,
      // rather than inventing a version or rendering a partial one.
      set({ error: message(error) });
      return undefined;
    }
  }

  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    read: () => state,
    refresh,

    /**
     * Begin a gesture. Nothing is sent; the sidebar only shows what the user
     * is doing.
     */
    begin(gesture) {
      if (state.submitting) return;
      set({ gesture, preview: gesture.preview });
    },

    /** Update the gesture while it is happening. */
    move(patch) {
      if (!state.gesture) return;
      const gesture = { ...state.gesture, ...patch };
      set({ gesture, preview: gesture.preview });
    },

    /** Abandon the gesture. Nothing was sent, so nothing has to be undone. */
    cancel() {
      set({ gesture: undefined, preview: undefined });
    },

    /**
     * Release the gesture as one request.
     *
     * The request names the version the user was looking at. A conflict means
     * the project moved underneath the sidebar, so the local gesture is
     * dropped and the view returns to what the daemon reports.
     */
    async commit(requestId, label) {
      const gesture = state.gesture;
      const project = state.confirmed;
      if (!gesture || !project) return undefined;
      const operations = gesture.operations;
      if (!operations?.length) { set({ gesture: undefined, preview: undefined }); return undefined; }
      for (const operation of operations) {
        if (!CONNECTED_OPERATIONS.has(operation.op)) {
          set({
            gesture: undefined, preview: undefined,
            error: `${operation.op} 尚未接通，只能试剪`,
          });
          return undefined;
        }
      }
      set({ submitting: true, error: undefined });
      let result;
      try {
        result = await call("native.project.edit", {
          project: projectId,
          requestId: requestId ?? canonicalOperationId({ ...gesture, base: project.revision.id }),
          baseRevision: project.revision.id,
          expectedVersion: project.version,
          ...(label ? { label } : {}),
          operations,
        });
      } catch (error) {
        // Drop the local gesture and restore from the daemon, so the sidebar
        // never keeps showing an edit the project does not contain.
        set({ gesture: undefined, preview: undefined, submitting: false });
        try {
          const current = await call("native.project.get", { project: projectId });
          await publishConfirmed(current);
        } catch { /* Keep the last confirmed version rather than inventing one. */ }
        set({ error: message(error) });
        return undefined;
      }
      // The edit committed. Only the daemon's answer becomes the committed
      // state: the project it returned and the snapshot at that exact
      // revision. Nothing the sidebar sent is kept as a local copy.
      set({
        project: result.project, confirmed: result.project,
        gesture: undefined, preview: undefined, submitting: false,
      });
      try {
        await publishConfirmed(result.project);
      } catch (error) {
        // The revision is confirmed but its snapshot could not be read. Say
        // so and drop the cues rather than showing the previous revision's
        // cues as if they were current.
        set({
          snapshot: undefined, cues: undefined, fps: undefined,
          durationFrames: undefined, duration: undefined,
          error: "修改已提交，但快照读取失败：" + message(error),
        });
      }
      return result;
    },

    async undo() {
      const project = state.confirmed;
      if (!project) return;
      try {
        const next = await call("native.project.navigate", {
          project: projectId, version: project.version, direction: "undo",
        });
        await publishConfirmed(next);
      } catch (error) {
        set({ error: message(error) });
        await refresh();
      }
    },

    async redo() {
      const project = state.confirmed;
      if (!project) return;
      try {
        const next = await call("native.project.navigate", {
          project: projectId, version: project.version, direction: "redo",
        });
        await publishConfirmed(next);
      } catch (error) {
        set({ error: message(error) });
        await refresh();
      }
    },

    async listCandidates() {
      return call("native.candidate.list", { project: projectId });
    },

    async createCandidate(name) {
      const project = state.confirmed;
      if (!project) return undefined;
      return call("native.candidate.create", {
        project: projectId,
        version: project.version,
        name,
      });
    },

    async adoptCandidate(candidateId, requestId) {
      const project = state.confirmed;
      if (!project) return undefined;
      const result = await call("native.candidate.adopt", {
        project: projectId,
        candidate: candidateId,
        version: project.version,
        requestId: requestId ?? canonicalOperationId({ kind: "adopt", id: candidateId, base: project.revision.id }),
      });
      if (result) await publishConfirmed(result);
      return result;
    },

    async discardCandidate(candidateId) {
      return call("native.candidate.discard", { project: projectId, candidate: candidateId });
    },

    async requestExport(params) {
      const project = state.confirmed;
      if (!project) return undefined;
      return call("native.export.request", {
        project: projectId,
        revision: project.revision.id,
        ...params,
      });
    },

    async approveExport(digest, allow) {
      return call("native.export.approve", {
        project: projectId,
        digest,
        allow,
      });
    },

    /** The version the sidebar is showing, or undefined before the first fetch. */
    confirmed: () => state.confirmed,
    /** Whether an operation is submitted to the daemon or only previewed. */
    isConnected: operation => CONNECTED_OPERATIONS.has(operation.op ?? operation),
  };
}
