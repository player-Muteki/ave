/**
 * P3-05 three-caption handoff across desktop sidebar, Pi candidate and mobile review.
 *
 * Exercises the real Studio native service, v3 dispatcher role checks,
 * daemon-backed sidebar session, Pi candidate tools, and mobile NativeReview
 * view without mocks or keyword simulation.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Studio } from "../src/studio.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import { registerNativeTools } from "../src/pi/native-tools.js";
import { daemonSession } from "../../../apps/web/src/cut/daemon-session.js";
import { moveCaption } from "../../../apps/web/src/cut/operations.js";
import { NativeReview } from "../../../apps/mobile/src/native.js";

const FONT = "b".repeat(64);
const ASSET = "a".repeat(64);

const directories: string[] = [];
afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function threeCaptionSnapshot() {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: ASSET, videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [{ id: "font", sha256: FONT }],
    sequence: {
      id: "seq-1", size: [1280, 720], fps: [25, 1], audioRate: 48000,
      tracks: [
        { id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 150], frames: [0, 150] }] },
        {
          id: "captions", kind: "caption",
          cues: [
            { id: "cue-1", frames: [0, 20], text: "第一句", fontId: "font" },
            { id: "cue-2", frames: [40, 60], text: "第二句", fontId: "font" },
            { id: "cue-3", frames: [80, 100], text: "第三句", fontId: "font" },
          ],
        },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

function fakePi() {
  const tools = new Map<string, { execute: (id: string, input: any, signal?: AbortSignal) => Promise<any> }>();
  const hooks: ((event: any) => any)[] = [];
  const api = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (_name: string, fn: any) => hooks.push(fn),
  };
  return {
    api: api as any,
    async call(name: string, input: any) {
      for (const hook of hooks) {
        const verdict = hook({ toolName: name, input });
        if (verdict?.block) throw new Error(verdict.reason);
      }
      return tools.get(name)!.execute("call", input);
    },
  };
}

function cueFrames(snapshot: Awaited<ReturnType<Studio["native"]["snapshot"]>>, id: string) {
  const track = snapshot.sequence.tracks.find(item => item.kind === "caption")!;
  return track.cues.find(cue => cue.id === id)!.frames;
}

describe("P3-05 three-caption handoff", () => {
  it("keeps desktop edits, Pi candidate isolation, mobile review, undo, restart and conflict refusal consistent", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-p3-handoff-"));
    directories.push(root);
    let studio = await Studio.open({ root });
    try {
      const owner = { role: "owner" as const, device: randomUUID() };
      const viewer = { role: "viewer" as const, device: randomUUID() };
      const dispatch = nativeDispatcher(studio.native);
      const ownerCall = async (method: string, params: any) => (await dispatch(owner, method, params)).value;
      const viewerCall = async (method: string, params: any) => (await dispatch(viewer, method, params)).value;

      const created = await studio.native.create({ name: "三字幕交接", snapshot: threeCaptionSnapshot() });
      const projectId = created.project.id;

      // 1. Desktop owner moves cue-1 -> R1.
      const sidebar = daemonSession(ownerCall as never, projectId);
      await sidebar.refresh();
      sidebar.begin({ kind: "caption.move", id: "cue-1", start: 5, end: 25, operations: moveCaption("cue-1", 5, 25) });
      const r1Edit = await sidebar.commit("desktop-r1", "手调第一条字幕");
      expect(r1Edit).toBeDefined();
      const r1 = (r1Edit as { project: { version: number; revision: { id: string } } }).project;
      expect(r1.version).toBe(2);

      // 2. Pi creates a candidate from R1 and edits only cue-2 and cue-3.
      const cand1 = await ownerCall("native.candidate.create", { project: projectId, version: r1.version, name: "对齐后两条" }) as { id: string; version: number };
      const pi = fakePi();
      registerNativeTools(pi.api, {
        service: studio.native,
        projectId,
        mode: "edit",
        candidateId: cand1.id,
        candidateVersion: cand1.version,
      });
      await pi.call("native_edit", {
        candidate: cand1.id,
        requestId: "pi-cues-2-3",
        operations: [
          { op: "caption.move", cueId: "cue-2", frames: [45, 65] },
          { op: "caption.move", cueId: "cue-3", frames: [85, 105] },
        ],
      });

      // 3. Phone (viewer) inspects R1 and the candidate: 2 changes, 0 conflicts.
      const phone = new NativeReview(viewerCall as never, "viewer");
      await phone.select(projectId);
      const diff = await phone.difference(cand1.id);
      expect(phone.snapshot.project?.revision.id).toBe(r1.revision.id);
      expect(diff?.changed.map(item => item.id).sort()).toEqual(["cue-2", "cue-3"]);
      expect(phone.snapshot.stale.get(cand1.id)?.stale).toBe(false);

      // 4. Owner adopts -> R2, then undoes once -> R1 (cue-1 hand edit preserved).
      const r2 = await sidebar.adoptCandidate(cand1.id, "adopt-r2") as { version: number; revision: { id: string } };
      expect(r2.version).toBe(3);
      const snapR2 = await studio.native.snapshot(projectId);
      expect(cueFrames(snapR2, "cue-1")).toEqual([5, 25]);
      expect(cueFrames(snapR2, "cue-2")).toEqual([45, 65]);
      expect(cueFrames(snapR2, "cue-3")).toEqual([85, 105]);

      await sidebar.undo();
      const afterUndo = sidebar.read().confirmed!;
      expect(afterUndo.revision.id).toBe(r1.revision.id);
      const snapUndo = await studio.native.snapshot(projectId);
      expect(cueFrames(snapUndo, "cue-1")).toEqual([5, 25]);
      expect(cueFrames(snapUndo, "cue-2")).toEqual([40, 60]);

      // 5. Restart Studio and verify persisted cue-1 edit survives.
      await studio.close();
      studio = await Studio.open({ root });
      const reopenedSnap = await studio.native.snapshot(projectId);
      expect(cueFrames(reopenedSnap, "cue-1")).toEqual([5, 25]);

      // 6. Second round: Pi opens candidate from R1; owner moves cue-2 -> R3;
      //    stale candidate reports conflict and refuses adoption.
      const dispatch2 = nativeDispatcher(studio.native);
      const ownerCall2 = async (method: string, params: any) => (await dispatch2(owner, method, params)).value;
      const head = await ownerCall2("native.project.get", { project: projectId }) as { version: number; revision: { id: string } };
      const cand2 = await ownerCall2("native.candidate.create", { project: projectId, version: head.version, name: "过期候选" }) as { id: string; version: number };
      const pi2 = fakePi();
      registerNativeTools(pi2.api, {
        service: studio.native,
        projectId,
        mode: "edit",
        candidateId: cand2.id,
        candidateVersion: cand2.version,
      });
      await pi2.call("native_edit", {
        candidate: cand2.id,
        requestId: "pi-conflict",
        operations: [{ op: "caption.move", cueId: "cue-2", frames: [50, 70] }],
      });
      const r3 = await ownerCall2("native.project.edit", {
        project: projectId,
        requestId: "owner-r3",
        baseRevision: head.revision.id,
        expectedVersion: head.version,
        operations: [{ op: "caption.move", cueId: "cue-2", frames: [42, 62] }],
      }) as { project: { version: number; revision: { id: string } } };

      const status = await ownerCall2("native.candidate.status", { project: projectId, candidate: cand2.id }) as { stale: boolean; conflicts: string[] };
      expect(status.stale).toBe(true);
      expect(status.conflicts).toContain("cue-2");
      await expect(ownerCall2("native.candidate.adopt", {
        project: projectId, candidate: cand2.id, version: r3.project.version, requestId: "adopt-stale",
      })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });

      // Discard leaves R3 untouched.
      const discarded = await ownerCall2("native.candidate.discard", { project: projectId, candidate: cand2.id }) as { status: string };
      expect(discarded.status).toBe("discarded");
      const finalSnap = await studio.native.snapshot(projectId);
      expect(cueFrames(finalSnap, "cue-2")).toEqual([42, 62]);
    } finally {
      await studio.close();
    }
  });
});
