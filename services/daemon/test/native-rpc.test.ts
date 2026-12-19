/** Native-only v4 dispatcher, role matrix and end-to-end behavior. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { binaries } from "../src/runtime.js";
import { registerMedia } from "../src/native/media-entry.js";
import { isNativeV4Method, nativeV4Operations } from "@ave/contracts";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import { Studio } from "../src/studio.js";
import baselineV4 from "../../../conformance/v4/access.json";

const SHA = "a".repeat(64);
const FONT = "b".repeat(64);

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let service: NativeProjectService;
let dispatch: ReturnType<typeof nativeDispatcher>;

function snapshot() {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [{ id: "font", sha256: FONT }],
    sequence: {
      id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
      tracks: [
        { id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }] },
        { id: "captions", kind: "caption", cues: [{ id: "line-1", frames: [0, 10], text: "x", fontId: "font" }] },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

/** Export requests compile a real plan, so their fixture needs real media. */
async function exportSnapshot(atRoot = root, store = cas) {
  const file = join(atRoot, `export-${randomUUID()}.mov`);
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror",
    "-f", "lavfi", "-i", "color=c=blue:s=32x18:r=25:d=2",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=2",
    "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le",
    "-video_track_timescale", "25", "-shortest", "-y", file,
  ]);
  const media = await registerMedia(store, file, { id: "A", mediaType: "video/quicktime" });
  const raw = snapshot() as Record<string, any>;
  raw.assets[0].sha256 = media.sha256;
  raw.assets[0].audioChannels = 1;
  raw.sequence.size = [32, 18];
  return raw;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-v4-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const { DatabaseSync } = await import("node:sqlite");
  service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
  dispatch = nativeDispatcher(service);
});

afterEach(async () => {
  await service.drain();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const owner = () => ({ role: "owner" as const, device: randomUUID() });
const operator = () => ({ role: "operator" as const, device: randomUUID() });
const viewer = () => ({ role: "viewer" as const, device: randomUUID() });

it("P1-05 and P3-03 persist native events and an offline native turn in Studio", async () => {
  const studioRoot = await mkdtemp(join(tmpdir(), "ave-native-studio-"));
  directories.push(studioRoot);
  let studio = await Studio.open({ root: studioRoot });
  try {
    const observed: string[] = [];
    studio.subscribe(event => {
      if (event.kind === "project") observed.push(event.ref);
    });
    const created = await studio.native.create({ name: "原生会话", snapshot: snapshot() });
    const { candidate } = await studio.native.createCandidate(created.project.id, 1, "候选");
    expect(observed).toEqual([created.head.id, candidate.head]);
    vi.spyOn(studio.models, "resolve").mockRejectedValue(new Error("offline"));
    const rpc = nativeDispatcher(studio.native, undefined, studio.nativeChat);
    const { value } = await rpc(owner(), "native.chat.ask", {
      project: created.project.id, candidate: candidate.id, version: 1,
      prompt: { mode: "plan", text: "只读核对" },
    });
    const turn = value as { id: string; branch: string };
    expect(turn.branch).toBe(candidate.id);
    expect((await studio.waitForTurn(turn.id)).status).toBe("failed");
    await studio.close();
    studio = await Studio.open({ root: studioRoot });
    const afterRestart = nativeDispatcher(studio.native, undefined, studio.nativeChat);
    const page = (await afterRestart(viewer(), "native.chat.page", {
      project: created.project.id, candidate: candidate.id,
    })).value as { turn: unknown; messages: { text: string }[] };
    expect(page.turn).toMatchObject({ id: turn.id, status: "failed" });
    expect(page.messages.map(message => message.text)).toEqual(["只读核对"]);
    expect(studio.events(0).filter(event => event.kind === "project").map(event => event.ref)).toEqual(observed);
    expect((await studio.native.get(created.project.id)).head.id).toBe(created.head.id);
  } finally {
    await studio.close();
  }
});

describe("the role matrix is enforced before anything else", () => {
  it("refuses every method a viewer may not call, before parsing", async () => {
    const blocked = [
      ...baselineV4.owner,
      ...baselineV4.operator,
      "__proto__", "constructor", "project.run", "cut.enter",
    ];
    for (const name of blocked) {
      await expect(dispatch(viewer(), name, null), name)
        .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  it("refuses every method an operator may not call", async () => {
    for (const name of baselineV4.owner) {
      await expect(dispatch(operator(), name, null), name)
        .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  it("allows an owner to call what the baseline grants", async () => {
    const created = await service.create({ name: "矩阵", snapshot: snapshot() });
    const result = await dispatch(owner(), "native.project.get", { project: created.project.id });
    expect((result.value as { id: string }).id).toBe(created.project.id);
  });

  it("refuses a name that is not a native method at all", async () => {
    for (const name of ["project.run", "cut.save", "job.export", "not.a.method"]) {
      await expect(dispatch(owner(), name, {}), name)
        .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  it("refuses invalid parameters for a permitted method", async () => {
    await expect(dispatch(owner(), "native.project.get", { project: "not-a-uuid" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("a client cannot declare its own role", () => {
  it("ignores a role sent in the request body", async () => {
    const created = await service.create({ name: "角色", snapshot: snapshot() });
    // An operator sends a body claiming to be the owner.
    await expect(dispatch(operator(), "native.project.edit", {
      project: created.project.id,
      requestId: "r1",
      baseRevision: created.head.id,
      expectedVersion: 1,
      role: "owner",
      operations: [{ op: "caption.move", cueId: "line-1", frames: [20, 30] }],
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    // Nothing was written.
    const after = await service.get(created.project.id);
    expect(after.project.version).toBe(1);
  });

  it("takes the actor from the connection, not from the parameters", async () => {
    const created = await service.create({ name: "角色", snapshot: snapshot() });
    const result = await dispatch(owner(), "native.project.edit", {
      project: created.project.id,
      requestId: "r1",
      baseRevision: created.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-1", frames: [20, 30] }],
    });
    // The revision records the role the connection actually had.
    const view = await service.get(created.project.id);
    expect(view.head.actor).toBe("owner");
    expect(result.value).toBeDefined();
  });
});

describe("the native-only registry", () => {
  it("names exactly the reviewed v4 methods and no legacy or migration method", () => {
    const names = [
      ...baselineV4.viewer, ...baselineV4.operator,
      ...baselineV4.pairedOnly, ...baselineV4.owner,
    ].sort();
    expect(names).toEqual(Object.keys(nativeV4Operations).sort());
    expect(baselineV4.protocol).toBe(4);
    for (const name of ["project.list", "project.run", "cut.save", "job.export",
      "native.migration.report", "native.migration.execute", "native.migration.history"]) {
      expect(isNativeV4Method(name)).toBe(false);
    }
  });
});

describe("the native methods work end to end", () => {
  it("creates, edits, undoes and reads back a project", async () => {
    const created = await dispatch(owner(), "native.project.create", {
      name: "端到端", snapshot: JSON.stringify(snapshot()),
    });
    const project = created.value as { id: string; version: number };
    const view = await service.get(project.id);
    const edited = await dispatch(owner(), "native.project.edit", {
      project: project.id,
      requestId: "r1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-1", frames: [20, 30] }],
    });
    expect((edited.value as { project: { version: number } }).project.version).toBe(2);

    const undone = await dispatch(owner(), "native.project.navigate", {
      project: project.id, version: 2, direction: "undo",
    });
    expect((undone.value as { version: number }).version).toBe(3);

    const snapshotText = await dispatch(viewer(), "native.project.snapshot", { project: project.id });
    expect(typeof snapshotText.value).toBe("string");
    const parsed = JSON.parse(snapshotText.value as string);
    expect(parsed.sequence.tracks).toHaveLength(2);
  });

  it("lists projects and revisions", async () => {
    const created = await service.create({ name: "列表", snapshot: snapshot() });
    const list = await dispatch(viewer(), "native.project.list", {});
    expect(Array.isArray(list.value)).toBe(true);
    const revisions = await dispatch(viewer(), "native.project.revisions", { project: created.project.id });
    expect((revisions.value as unknown[]).length).toBeGreaterThan(0);
  });

  it("runs a candidate through create, edit, status and adopt", async () => {
    const created = await service.create({ name: "候选", snapshot: snapshot() });
    const candidate = await dispatch(owner(), "native.candidate.create", {
      project: created.project.id, version: 1, name: "节奏 A",
    });
    const id = (candidate.value as { id: string }).id;
    const edited = await dispatch(owner(), "native.candidate.edit", {
      project: created.project.id, candidate: id, requestId: "c1", expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-1", frames: [20, 30] }],
    });
    expect(edited.value).toBeDefined();
    const status = await dispatch(viewer(), "native.candidate.status", {
      project: created.project.id, candidate: id,
    });
    expect((status.value as { stale: boolean }).stale).toBe(false);
    const adopted = await dispatch(owner(), "native.candidate.adopt", {
      project: created.project.id, candidate: id, version: 1, requestId: "adopt-1",
    });
    expect((adopted.value as { version: number }).version).toBe(2);
  });

  it("a viewer may read candidates but not create one", async () => {
    const created = await service.create({ name: "只读", snapshot: snapshot() });
    const list = await dispatch(viewer(), "native.candidate.list", { project: created.project.id });
    expect(Array.isArray(list.value)).toBe(true);
    await expect(dispatch(viewer(), "native.candidate.create", {
      project: created.project.id, version: 1, name: "越权",
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});

describe("export", () => {
  it("P2-02 identifies the exact requested options in each approval summary", async () => {
    const created = await service.create({ name: "导出参数", snapshot: await exportSnapshot() });
    const common = { project: created.project.id, revision: created.head.id, format: "h264" as const };
    const normal = await service.requestExport({ ...common, quality: 80, burnCaptions: true });
    const compressed = await service.requestExport({ ...common, quality: 60, burnCaptions: true });
    const clean = await service.requestExport({ ...common, quality: 80, burnCaptions: false });
    expect(new Set([normal.digest, compressed.digest, clean.digest]).size).toBe(3);
    expect(normal.summary).toContain("质量 80");
    expect(compressed.summary).toContain("质量 60");
    expect(clean.summary).toContain("不烧录字幕");
  });

  it("requesting an export produces something to approve, not a file", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    const pending = await dispatch(owner(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264", quality: 80,
    });
    const value = pending.value as { digest: string; summary: string; planDigest: string; revision: string };
    expect(value.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(value.planDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(value.revision).toBe(view.head.id);
    // The summary says what is being approved.
    expect(value.summary).toContain("h264");
  });

  it("refuses an export for a revision that is not current", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    await expect(dispatch(owner(), "native.export.request", {
      project: created.project.id, revision: randomUUID(), format: "h264",
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("refuses to approve a request that does not exist", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    await expect(dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest: "0".repeat(64), allow: true,
    })).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });
  });

  it("a refused export produces nothing", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    const pending = await dispatch(owner(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    });
    const digest = (pending.value as { digest: string }).digest;
    const refused = await dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest, allow: false,
    });
    expect(refused.value).toBeNull();
    // The request is consumed, so it cannot be approved afterwards.
    await expect(dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    })).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });
  });

  it("an operator may request an export but not approve one", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    const pending = await dispatch(operator(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    });
    const digest = (pending.value as { digest: string }).digest;
    await expect(dispatch(operator(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("lists export state only to the owner and the operator who requested it", async () => {
    const created = await service.create({ name: "导出状态", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    const firstActor = operator();
    const secondActor = operator();
    const first = await dispatch(firstActor, "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264", requestId: "first-export",
    });
    const firstDigest = (first.value as { digest: string }).digest;
    await dispatch(secondActor, "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264", requestId: "second-export",
    });

    const own = await dispatch(firstActor, "native.export.list", { project: created.project.id, offset: 0 });
    expect(own.value).toHaveLength(1);
    expect(own.value).toEqual([expect.objectContaining({ digest: firstDigest, state: "pending" })]);
    const all = await dispatch(owner(), "native.export.list", { project: created.project.id, offset: 0 });
    expect(all.value).toHaveLength(2);

    await dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest: firstDigest, allow: false,
    });
    const refused = await dispatch(firstActor, "native.export.list", { project: created.project.id, offset: 0 });
    expect(refused.value).toEqual([expect.objectContaining({ digest: firstDigest, state: "refused" })]);
    await expect(dispatch(viewer(), "native.export.list", {
      project: created.project.id, offset: 0,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("publishes project events when export state changes", async () => {
    const studioRoot = await mkdtemp(join(tmpdir(), "ave-export-events-"));
    directories.push(studioRoot);
    const studio = await Studio.open({ root: studioRoot });
    try {
      const store = new ContentAddressedStore(join(studioRoot, "cas"));
      const created = await studio.native.create({
        name: "导出事件", snapshot: await exportSnapshot(studioRoot, store),
      });
      const rpc = nativeDispatcher(studio.native);
      const events: { kind: string; project: string; ref: string }[] = [];
      studio.subscribe(event => {
        if (event.project === created.project.id) events.push(event);
      });
      const pending = await rpc(owner(), "native.export.request", {
        project: created.project.id, revision: created.head.id, format: "h264",
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "project", ref: created.head.id });
      await rpc(owner(), "native.export.approve", {
        project: created.project.id,
        digest: (pending.value as { digest: string }).digest,
        allow: false,
      });
      expect(events).toHaveLength(2);

      const approvedRequest = await rpc(owner(), "native.export.request", {
        project: created.project.id, revision: created.head.id, format: "h264",
        burnCaptions: false, requestId: "approved-export",
      });
      const approvedDigest = (approvedRequest.value as { digest: string }).digest;
      expect(events).toHaveLength(3);
      await rpc(owner(), "native.export.approve", {
        project: created.project.id, digest: approvedDigest, allow: true,
      });
      expect(events).toHaveLength(4);
      const list = await rpc(owner(), "native.export.list", { project: created.project.id, offset: 0 });
      const approved = (list.value as { digest: string; state: string; result?: { qa: { decodedFrames: number } } }[])
        .find(item => item.digest === approvedDigest);
      expect(approved?.state).toBe("approved");
      expect(approved?.result?.qa.decodedFrames).toBeGreaterThan(0);
    } finally {
      await studio.close();
    }
  });

  it("a viewer may not request an export", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    await expect(dispatch(viewer(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("an approval is refused when the project moved after the request", async () => {
    const created = await service.create({ name: "导出", snapshot: await exportSnapshot() });
    const view = await service.get(created.project.id);
    const pending = await dispatch(owner(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    });
    const digest = (pending.value as { digest: string }).digest;
    // The project moves while the request is waiting.
    await service.edit({
      project: created.project.id, requestId: "move",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-1", frames: [20, 30] }],
    });
    await expect(dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("binds the actual plan and rejects reuse of a request id with different params", async () => {
    const created = await service.create({ name: "导出幂等", snapshot: await exportSnapshot() });
    const common = {
      project: created.project.id, revision: created.head.id, format: "h264" as const,
      quality: 80, burnCaptions: false, requestId: "export-1",
    };
    const first = await service.requestExport(common);
    const retry = await service.requestExport(common);
    expect(retry).toEqual(first);
    expect(first.planDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.planDigest).not.toBe(created.head.contentHash);
    await expect(service.requestExport({ ...common, quality: 60 }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("reopens a retryable failure and replays a completed result without another publish", async () => {
    const created = await service.create({ name: "导出重试", snapshot: await exportSnapshot() });
    const pending = await service.requestExport({
      project: created.project.id, revision: created.head.id,
      format: "h264", burnCaptions: false, requestId: "export-retry",
    });
    const scheduler = (service as any).scheduler;
    const failure = vi.spyOn(scheduler, "render").mockRejectedValueOnce(new Error("injected retry"));
    await expect(service.approveExport({ project: created.project.id, digest: pending.digest, allow: true }))
      .rejects.toThrow("injected retry");
    failure.mockRestore();
    const published = vi.spyOn(cas, "importFile");
    const buffered = vi.spyOn(cas, "putBytes");
    const delivered = await service.approveExport({ project: created.project.id, digest: pending.digest, allow: true });
    const replayed = await service.approveExport({ project: created.project.id, digest: pending.digest, allow: true });
    expect(replayed).toEqual(delivered);
    expect(published).toHaveBeenCalledTimes(1);
    expect(buffered).not.toHaveBeenCalled();
    await rm(cas.pathFor(delivered!.blob));
    await expect(service.approveExport({ project: created.project.id, digest: pending.digest, allow: true }))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  }, 180_000);

  it("recovers an interrupted claim in a new service instance", async () => {
    const created = await service.create({ name: "导出恢复", snapshot: await exportSnapshot() });
    const pending = await service.requestExport({
      project: created.project.id, revision: created.head.id,
      format: "h264", burnCaptions: false, requestId: "export-crash",
    });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, "ave.sqlite"));
    db.exec("UPDATE native_pending_exports SET state='claimed'");
    const reopened = new NativeProjectService(db, cas, root);
    try {
      const retried = await reopened.requestExport({
        project: created.project.id, revision: created.head.id,
        format: "h264", burnCaptions: false, requestId: "export-crash",
      });
      expect(retried.digest).toBe(pending.digest);
      const delivered = await reopened.approveExport({
        project: created.project.id, digest: pending.digest, allow: true,
      });
      expect(delivered?.qa.decodedFrames).toBe(50);
    } finally {
      await reopened.drain();
      db.close();
    }
  }, 180_000);

  it("P7-05 lets the requesting operator download the approved bytes", async () => {
    const created = await service.create({ name: "原生受控下载", snapshot: await exportSnapshot() });
    const requester = operator();
    const pending = await dispatch(requester, "native.export.request", {
      project: created.project.id, revision: created.head.id,
      range: [0, 1], format: "png", burnCaptions: false,
    });
    const digest = (pending.value as { digest: string }).digest;
    const approved = await dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    });
    expect(approved.value).toMatchObject({
      qa: { decodedFrames: 1, video: true, audio: false, duration: 0 },
    });
    const delivery = approved.value as { blob: { sha256: string; bytes: string; mediaType: string } };
    const response = await dispatch(requester, "native.export.download", {
      project: created.project.id, digest, offset: 0, length: 17,
    }) as { value: Record<string, unknown>; body?: Uint8Array };
    const expected = await cas.readChunk(delivery.blob, 0n, 17n);
    const { sha256Bytes } = await import("@ave/cas");
    expect(response.body).toEqual(expected);
    expect(response.value).toEqual({
      project: created.project.id,
      digest,
      revision: created.head.id,
      offset: 0,
      length: expected.length,
      sha256: sha256Bytes(expected),
      blob: delivery.blob,
    });
  }, 180_000);

  it("P7-05 applies revocation to the downloading device, not to the owner", async () => {
    const created = await service.create({ name: "下载设备撤销", snapshot: await exportSnapshot() });
    const requester = operator();
    const approver = owner();
    const other = operator();
    const readOnly = viewer();
    const key = (actor: { role: string; device: string }) => `${actor.role}:${actor.device}`;
    const current = new Set([requester, approver, other, readOnly].map(key));
    const secure = nativeDispatcher(service, actor => current.has(key(actor)));
    const pending = await secure(requester, "native.export.request", {
      project: created.project.id, revision: created.head.id,
      range: [0, 1], format: "png", burnCaptions: false,
    });
    const digest = (pending.value as { digest: string }).digest;
    await secure(approver, "native.export.approve", {
      project: created.project.id, digest, allow: true,
    });
    const read = { project: created.project.id, digest, offset: 0, length: 1 };
    await expect(secure(other, "native.export.download", read))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(secure(readOnly, "native.export.download", read))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    current.delete(key(requester));
    await expect(secure(requester, "native.export.download", read))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const ownerRead = await secure(approver, "native.export.download", read);
    expect(ownerRead.body).toHaveLength(1);
    expect(ownerRead.value).toMatchObject({ revision: created.head.id, digest });

    // Revocation between the disk read and the reply still suppresses the body.
    current.add(key(requester));
    let checks = 0;
    const duringRead = nativeDispatcher(service, actor => {
      if (actor.device === requester.device && ++checks === 2) current.delete(key(requester));
      return current.has(key(actor));
    });
    await expect(duringRead(requester, "native.export.download", read))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(checks).toBe(2);
  }, 180_000);

  it("P7-05 refuses pending, expired, out-of-range and missing downloads", async () => {
    const created = await service.create({ name: "下载状态检查", snapshot: await exportSnapshot() });
    const requester = operator();
    const pending = await dispatch(requester, "native.export.request", {
      project: created.project.id, revision: created.head.id,
      range: [0, 1], format: "png", burnCaptions: false,
    });
    const digest = (pending.value as { digest: string }).digest;
    const read = { project: created.project.id, digest, offset: 0, length: 1 };
    await expect(dispatch(requester, "native.export.download", read))
      .rejects.toMatchObject({ code: "WORKFLOW_STATE" });
    const approved = await dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    });
    const delivery = approved.value as { blob: { sha256: string; bytes: string; mediaType: string } };
    await expect(dispatch(requester, "native.export.download", {
      ...read, offset: Number(delivery.blob.bytes),
    })).rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await expect(dispatch(requester, "native.export.download", read))
        .rejects.toMatchObject({ code: "APPROVAL_EXPIRED" });
    } finally {
      vi.useRealTimers();
    }
    await rm(cas.pathFor(delivery.blob));
    await expect(dispatch(requester, "native.export.download", read))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  }, 180_000);

  it("P2-02 refuses a PNG export that does not name exactly one frame", async () => {
    const created = await service.create({ name: "PNG 单帧范围", snapshot: await exportSnapshot() });
    for (const range of [undefined, [0, 2]] as const) {
      await expect(dispatch(owner(), "native.export.request", {
        project: created.project.id, revision: created.head.id,
        ...(range ? { range } : {}), format: "png", burnCaptions: false,
      })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });

  it("P7-05 delivers HEVC, ProRes, WAV and FLAC end to end through v3 RPC", async () => {
    const created = await service.create({ name: "多格式交付", snapshot: await exportSnapshot() });
    const approver = owner();
    const cases = [
      { format: "hevc", mediaType: "video/mp4", video: true, audio: true, frames: 50, quality: 75 },
      { format: "prores", mediaType: "video/quicktime", video: true, audio: true, frames: 50 },
      { format: "wav", mediaType: "audio/wav", video: false, audio: true, frames: 0 },
      { format: "flac", mediaType: "audio/flac", video: false, audio: true, frames: 0 },
    ] as const;
    for (const item of cases) {
      const pending = await dispatch(approver, "native.export.request", {
        project: created.project.id,
        revision: created.head.id,
        format: item.format,
        burnCaptions: false,
        ...("quality" in item ? { quality: item.quality } : {}),
        requestId: `multi-${item.format}`,
      });
      const digest = (pending.value as { digest: string }).digest;
      const approved = await dispatch(approver, "native.export.approve", {
        project: created.project.id, digest, allow: true,
      });
      const delivery = approved.value as {
        blob: { sha256: string; bytes: string; mediaType: string };
        qa: { decodedFrames: number; video: boolean; audio: boolean; duration: number };
      };
      expect(delivery.blob.mediaType, item.format).toBe(item.mediaType);
      expect(delivery.qa.video, item.format).toBe(item.video);
      expect(delivery.qa.audio, item.format).toBe(item.audio);
      expect(delivery.qa.decodedFrames, item.format).toBe(item.frames);
      const chunk = await dispatch(approver, "native.export.download", {
        project: created.project.id, digest, offset: 0, length: 64,
      }) as { body?: Uint8Array };
      expect(chunk.body?.length, item.format).toBeGreaterThan(0);
    }
  }, 180_000);

  it("P7-05 refuses WAV and FLAC requests on a silent project", async () => {
    const raw = await exportSnapshot();
    delete raw.assets[0].audioRate;
    delete raw.assets[0].audioChannels;
    const created = await service.create({ name: "无声工程", snapshot: raw });
    for (const format of ["wav", "flac"] as const) {
      await expect(dispatch(owner(), "native.export.request", {
        project: created.project.id, revision: created.head.id, format,
      })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });
});
