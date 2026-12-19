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
 */
import { canonicalOperationId } from "./operations.js";

/** Operations this session can submit. Anything else stays preview-only. */
export const CONNECTED_OPERATIONS = new Set([
  "caption.move", "caption.edit", "caption.add", "clip.move", "clip.trim", "clip.split", "clip.delete",
]);

export function daemonSession(call, projectId) {
  const listeners = new Set();
  let state = {
    project: undefined,
    /** The version the daemon confirmed. The sidebar never shows anything else as committed. */
    confirmed: undefined,
    /** The gesture in progress. Never persisted, never sent until it is released. */
    gesture: undefined,
    /** Local feedback for the gesture. */
    preview: undefined,
    submitting: false,
    error: undefined,
  };

  const set = patch => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  /** Fetch the version the daemon says is current. */
  async function refresh() {
    const project = await call("native.project.get", { project: projectId });
    set({ project, confirmed: project, error: undefined });
    return project;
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
      try {
        const result = await call("native.project.edit", {
          project: projectId,
          requestId: requestId ?? canonicalOperationId(gesture),
          baseRevision: project.revision.id,
          expectedVersion: project.version,
          ...(label ? { label } : {}),
          operations,
        });
        // Only the daemon's answer becomes the committed state.
        set({
          project: result.project, confirmed: result.project,
          gesture: undefined, preview: undefined, submitting: false, error: undefined,
        });
        return result;
      } catch (error) {
        // Drop the local gesture and restore from the daemon, so the sidebar
        // never keeps showing an edit the project does not contain.
        set({ gesture: undefined, preview: undefined, submitting: false });
        try {
          const current = await call("native.project.get", { project: projectId });
          set({ project: current, confirmed: current });
        } catch { /* Keep the last confirmed version rather than inventing one. */ }
        set({ error: error instanceof Error ? error.message : "提交失败" });
        return undefined;
      }
    },

    async undo() {
      const project = state.confirmed;
      if (!project) return;
      const next = await call("native.project.navigate", {
        project: projectId, version: project.version, direction: "undo",
      });
      set({ project: next, confirmed: next, error: undefined });
    },

    async redo() {
      const project = state.confirmed;
      if (!project) return;
      const next = await call("native.project.navigate", {
        project: projectId, version: project.version, direction: "redo",
      });
      set({ project: next, confirmed: next, error: undefined });
    },

    async listCandidates() {
      return call("native.candidate.list", { project: projectId });
    },

    async createCandidate(name) {
      const project = state.confirmed;
      if (!project) return undefined;
      return call("native.candidate.create", {
        project: projectId,
        expectedVersion: project.version,
        name,
      });
    },

    async adoptCandidate(candidateId, requestId) {
      const project = state.confirmed;
      if (!project) return undefined;
      const result = await call("native.candidate.adopt", {
        project: projectId,
        candidate: candidateId,
        expectedVersion: project.version,
        requestId: requestId ?? canonicalOperationId({ kind: "adopt", id: candidateId }),
      });
      if (result?.project) set({ project: result.project, confirmed: result.project, error: undefined });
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
