/**
 * P7 batch 7A: the version 3 dispatcher.
 *
 * The plan requires the role matrix, the dispatcher, the generated schema and
 * the over-reach tests to be updated together, and forbids a client from
 * declaring its own role. This checks the dispatcher enforces the matrix and
 * that version 2 is untouched.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { isMethod, operations, type Method } from "@ave/contracts";
import { isNativeMethod, nativeOperations, type NativeMethod } from "@ave/contracts";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import baselineV2 from "../../../conformance/v2/access.json";
import baselineV3 from "../../../conformance/v3/access.json";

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

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-v3-"));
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

describe("the role matrix is enforced before anything else", () => {
  it("refuses every method a viewer may not call, before parsing", async () => {
    const blocked = [
      ...baselineV3.owner,
      ...baselineV3.operator,
      "__proto__", "constructor", "project.run", "cut.enter",
    ];
    for (const name of blocked) {
      await expect(dispatch(viewer(), name, null), name)
        .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  it("refuses every method an operator may not call", async () => {
    for (const name of baselineV3.owner) {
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

describe("version 2 and version 3 stay separate", () => {
  it("no native method is a version 2 method", () => {
    const v2 = new Set(Object.keys(operations));
    for (const name of Object.keys(nativeOperations)) {
      expect(v2.has(name), name).toBe(false);
      expect(isMethod(name), name).toBe(false);
      expect(isNativeMethod(name), name).toBe(true);
    }
  });

  it("no version 2 method is a native method", () => {
    for (const name of Object.keys(operations) as Method[]) {
      expect(isNativeMethod(name), name).toBe(false);
    }
  });

  it("the version 2 baseline is unchanged", () => {
    const names = [...baselineV2.viewer, ...baselineV2.operator, ...baselineV2.pairedOnly, ...baselineV2.owner].sort();
    expect(names).toEqual(Object.keys(operations).sort());
    expect(baselineV2.protocol).toBe(2);
  });

  it("the version 3 baseline names exactly the native methods", () => {
    const names = [...baselineV3.viewer, ...baselineV3.operator, ...baselineV3.owner].sort();
    expect(names).toEqual(Object.keys(nativeOperations).sort());
    expect(baselineV3.protocol).toBe(3);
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
  it("requesting an export produces something to approve, not a file", async () => {
    const created = await service.create({ name: "导出", snapshot: snapshot() });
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
    const created = await service.create({ name: "导出", snapshot: snapshot() });
    await expect(dispatch(owner(), "native.export.request", {
      project: created.project.id, revision: randomUUID(), format: "h264",
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("refuses to approve a request that does not exist", async () => {
    const created = await service.create({ name: "导出", snapshot: snapshot() });
    await expect(dispatch(owner(), "native.export.approve", {
      project: created.project.id, digest: "0".repeat(64), allow: true,
    })).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });
  });

  it("a refused export produces nothing", async () => {
    const created = await service.create({ name: "导出", snapshot: snapshot() });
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
    const created = await service.create({ name: "导出", snapshot: snapshot() });
    const view = await service.get(created.project.id);
    const pending = await dispatch(operator(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    });
    const digest = (pending.value as { digest: string }).digest;
    await expect(dispatch(operator(), "native.export.approve", {
      project: created.project.id, digest, allow: true,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("a viewer may not request an export", async () => {
    const created = await service.create({ name: "导出", snapshot: snapshot() });
    const view = await service.get(created.project.id);
    await expect(dispatch(viewer(), "native.export.request", {
      project: created.project.id, revision: view.head.id, format: "h264",
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("an approval is refused when the project moved after the request", async () => {
    const created = await service.create({ name: "导出", snapshot: snapshot() });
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
});
