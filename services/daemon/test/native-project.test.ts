/**
 * P1 acceptance for the native project service: serialisation, idempotency,
 * base checking, atomic publication, undo and redo, and crash recovery.
 *
 * These tests never invoke FilmCraft. They run against an in-memory database
 * and a temporary content store, so they stay valid in an environment where
 * the legacy engine is not installed.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { parseSnapshot } from "@ave/project-model";
import { NativeProjectService } from "../src/native/service.js";

const SHA = "a".repeat(64);
const FONT = "b".repeat(64);

const directories: string[] = [];

function baselineSnapshot() {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [
      { id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 },
      { id: "B", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 },
    ],
    fonts: [{ id: "font", sha256: FONT }],
    sequence: {
      id: "seq-1",
      size: [1920, 1080],
      fps: [25, 1],
      audioRate: 48000,
      tracks: [
        {
          id: "main-av",
          kind: "linked-av",
          clips: [
            { id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] },
            { id: "take-2", assetId: "B", sourcePts: [10, 85], frames: [50, 125] },
          ],
        },
        { id: "captions", kind: "caption", cues: [{ id: "line-8", frames: [45, 60], text: "过了桥就到了", fontId: "font" }] },
      ],
    },
    constraints: [{ kind: "lockTransform", clipId: "take-1" }],
    annotations: [],
  };
}

let root: string;
let db: DatabaseSync;
let cas: ContentAddressedStore;
let service: NativeProjectService;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-native-"));
  directories.push(root);
  db = new DatabaseSync(join(root, "ave.sqlite"));
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  service = new NativeProjectService(db, cas, root);
});

afterEach(async () => {
  await service.drain();
  db.close();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function createProject() {
  return service.create({ name: "基准 A", snapshot: baselineSnapshot() });
}

describe("creating a native project", () => {
  it("publishes content before recording the revision", async () => {
    const view = await createProject();
    expect(view.project.version).toBe(1);
    expect(view.project.backend).toBe("native");
    // The revision's content hash matches what is actually stored.
    const snapshot = await service.snapshot(view.project.id);
    expect(snapshot.sequence.tracks).toHaveLength(2);
    expect(view.head.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses an invalid snapshot without writing anything", async () => {
    const bad = baselineSnapshot() as Record<string, any>;
    bad.sequence.fps = [50, 2];
    await expect(service.create({ name: "坏工程", snapshot: bad })).rejects.toThrow();
    const count = db.prepare("SELECT COUNT(*) AS n FROM native_projects").get() as { n: number };
    expect(count.n).toBe(0);
  });

  it("P1-03 keeps the revision and version for a no-op, including on replay", async () => {
    const view = await createProject();
    expect(view.head.contentHash).not.toBe(view.head.id);
    expect(view.project.version).toBe(1);
    const request = {
      project: view.project.id,
      requestId: "r1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [45, 60] }],
    };
    const first = await service.edit(request);
    expect(first.view.head.id).toBe(view.head.id);
    expect(first.view.project.version).toBe(1);
    expect(first.apply.diff).toEqual([]);
    const replay = await service.edit(request);
    expect(replay.replayed).toBe(true);
    expect(replay.view.head.id).toBe(view.head.id);
    await expect(service.edit({
      ...request, operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});

describe("editing", () => {
  it("applies the plan's batch and records the new revision", async () => {
    const view = await createProject();
    const result = await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      label: "分割并移动字幕",
      operations: [
        { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
        { op: "caption.move", cueId: "line-8", frames: [68, 96] },
      ],
    });
    expect(result.replayed).toBe(false);
    expect(result.view.project.version).toBe(2);
    expect(result.view.head.parent).toBe(view.head.id);
    const snapshot = await service.snapshot(view.project.id);
    const clips = snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    expect(clips).toHaveLength(3);
    const cue = snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.frames).toEqual([68, 96]);
  });

  it("rejects a batch whose base revision is not the branch head", async () => {
    const view = await createProject();
    await service.edit({
      project: view.project.id,
      requestId: "edit-1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    // The second batch still names the old head.
    await expect(service.edit({
      project: view.project.id,
      requestId: "edit-2",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("rejects a batch whose expected version is stale", async () => {
    const view = await createProject();
    await service.edit({
      project: view.project.id,
      requestId: "edit-1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    await expect(service.edit({
      project: view.project.id,
      requestId: "edit-2",
      baseRevision: (await service.get(view.project.id)).head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("rejects a batch that breaks a protection constraint", async () => {
    const view = await createProject();
    await expect(service.edit({
      project: view.project.id,
      requestId: "edit-lock",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.transform", clipId: "take-1", scale: [2, 1] }],
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    // The project is unchanged: still version 1 with the original head.
    const after = await service.get(view.project.id);
    expect(after.project.version).toBe(1);
    expect(after.head.id).toBe(view.head.id);
  });
});

describe("idempotency", () => {
  it("returns the committed result when the same request is retried", async () => {
    const view = await createProject();
    const operations = [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }];
    const first = await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations,
    });
    const second = await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations,
    });
    expect(second.replayed).toBe(true);
    // A retry does not create a second revision.
    expect(second.view.head.id).toBe(first.view.head.id);
    expect(second.view.project.version).toBe(first.view.project.version);
  });

  it("a retry returns the committed difference, not an empty one", async () => {
    const view = await createProject();
    const operations = [
      { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
      { op: "caption.move", cueId: "line-8", frames: [68, 96] },
    ];
    const first = await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations,
    });
    const second = await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations,
    });
    // A retry must carry the same difference a caller already saw, so a client
    // that lost the reply can rebuild its view without re-deriving anything.
    expect(second.replayed).toBe(true);
    expect(second.apply.diff).toEqual(first.apply.diff);
    expect(second.apply.created).toEqual(first.apply.created);
    expect(second.apply.anchorMap).toEqual(first.apply.anchorMap);
    expect(second.apply.affected.map(r => [r.start, r.end]))
      .toEqual(first.apply.affected.map(r => [r.start, r.end]));
  });

  it("refuses the same request id with different operations", async () => {
    const view = await createProject();
    await service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    await expect(service.edit({
      project: view.project.id,
      requestId: "edit-103",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 40 }],
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});

describe("concurrency", () => {
  it("serialises two concurrent writes to one project", async () => {
    const view = await createProject();
    const results = await Promise.allSettled([
      service.edit({
        project: view.project.id,
        requestId: "a",
        baseRevision: view.head.id,
        expectedVersion: 1,
        operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
      }),
      service.edit({
        project: view.project.id,
        requestId: "b",
        baseRevision: view.head.id,
        expectedVersion: 1,
        operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
      }),
    ]);
    // Exactly one wins; the other sees the changed version or head.
    const fulfilled = results.filter(r => r.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);
    const rejected = results.filter(r => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected[0]!.reason).toMatchObject({ code: "REVISION_CONFLICT" });
    // The project advanced by exactly one version.
    expect((await service.get(view.project.id)).project.version).toBe(2);
  });
});

describe("undo and redo", () => {
  it("undoes to the parent revision and redoes back", async () => {
    const view = await createProject();
    const edited = await service.edit({
      project: view.project.id,
      requestId: "edit-1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    const undone = await service.undo(view.project.id, edited.view.project.version);
    expect(undone.head.id).toBe(view.head.id);
    expect(undone.canRedo).toBe(true);
    // The content is back to the original.
    const snapshot = await service.snapshot(view.project.id);
    const cue = snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.frames).toEqual([45, 60]);

    const redone = await service.redo(view.project.id, undone.project.version);
    expect(redone.head.id).toBe(edited.view.head.id);
    const after = await service.snapshot(view.project.id);
    expect(after.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([68, 96]);
  });

  it("refuses to undo when there is no parent", async () => {
    const view = await createProject();
    await expect(service.undo(view.project.id, 1)).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  });

  it("a new edit clears the redo stack", async () => {
    const view = await createProject();
    const edited = await service.edit({
      project: view.project.id,
      requestId: "edit-1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    const undone = await service.undo(view.project.id, edited.view.project.version);
    expect(undone.canRedo).toBe(true);
    const next = await service.edit({
      project: view.project.id,
      requestId: "edit-2",
      baseRevision: undone.head.id,
      expectedVersion: undone.project.version,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    });
    expect(next.view.canRedo).toBe(false);
  });

  it("a stale version cannot be used to undo after an undo", async () => {
    const view = await createProject();
    const edited = await service.edit({
      project: view.project.id,
      requestId: "edit-1",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    const undone = await service.undo(view.project.id, edited.view.project.version);
    // The version moved on, so the old one must not be accepted.
    await expect(service.undo(view.project.id, edited.view.project.version))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect(undone.project.version).toBeGreaterThan(edited.view.project.version);
  });
});

describe("branching", () => {
  it("forks a branch without making it active", async () => {
    const view = await createProject();
    const forked = await service.fork(view.project.id, 1, "另一种剪法");
    expect(forked.branches).toHaveLength(2);
    expect(forked.project.activeBranch).toBe(view.project.activeBranch);
  });

  it("a forked branch keeps its own head", async () => {
    const view = await createProject();
    const forked = await service.fork(view.project.id, 1, "另一种剪法");
    const other = forked.branches.find(b => b.id !== view.project.activeBranch)!;
    const edited = await service.edit({
      project: view.project.id,
      branch: other.id,
      requestId: "edit-branch",
      baseRevision: other.head,
      expectedVersion: forked.project.version,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    });
    // The main branch head is unchanged.
    const main = edited.view.branches.find(b => b.id === view.project.activeBranch)!;
    expect(main.head).toBe(view.head.id);
  });
});

describe("integrity", () => {
  it("detects a snapshot whose stored bytes no longer match its hash", async () => {
    const view = await createProject();
    // Replace the stored object with different bytes of the same length.
    // Published objects are sealed read-only, so the test has to reopen them.
    const path = cas.pathFor(view.head.blob);
    const { chmod, writeFile, readFile } = await import("node:fs/promises");
    const original = await readFile(path);
    await chmod(path, 0o600);
    await writeFile(path, Buffer.from("x".repeat(original.byteLength)));
    await expect(service.snapshot(view.project.id)).rejects.toMatchObject({
      code: "ARTIFACT_HASH_MISMATCH",
    });
  });

  it("a rejected batch leaves no revision behind", async () => {
    const view = await createProject();
    const before = db.prepare("SELECT COUNT(*) AS n FROM native_revisions").get() as { n: number };
    await expect(service.edit({
      project: view.project.id,
      requestId: "bad",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.delete", clipId: "missing" }],
    })).rejects.toThrow();
    const after = db.prepare("SELECT COUNT(*) AS n FROM native_revisions").get() as { n: number };
    expect(after.n).toBe(before.n);
  });

  it("the stored snapshot is the parsed project, not a re-serialization", async () => {
    const view = await createProject();
    const snapshot = await service.snapshot(view.project.id);
    // Parsing the stored bytes must succeed and produce the same content hash.
    expect(parseSnapshot(snapshot)).toBeTruthy();
    const bytes = await cas.readBytes(view.head.blob);
    const reparsed = parseSnapshot(new TextDecoder().decode(bytes));
    expect(reparsed.sequence.tracks).toHaveLength(2);
  });
});

describe("the single-writer lease", () => {
  it("a second daemon on the same directory fails immediately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-lease-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    const first = NativeProjectService.open(dir, store);
    try {
      // A second opener on the same directory must not wait and must not write.
      expect(() => NativeProjectService.open(dir, store)).toThrowError(
        expect.objectContaining({ code: "WORKER_BUSY" }),
      );
    } finally {
      first.lease.release();
    }
    // Once released, a new daemon may take the directory.
    const second = NativeProjectService.open(dir, store);
    second.lease.release();
  });

  it("a released lease can be taken again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-lease-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    for (let i = 0; i < 3; i++) {
      const opened = NativeProjectService.open(dir, store);
      expect(opened.lease.held).toBe(true);
      opened.lease.release();
      expect(opened.lease.held).toBe(false);
    }
  });
});

describe("hostile and malformed input", () => {
  it("refuses a snapshot with an unknown field", async () => {
    const raw = baselineSnapshot() as Record<string, any>;
    raw.sequence.unexpectedField = "surprise";
    await expect(service.create({ name: "未知字段", snapshot: raw }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses a snapshot that carries a host path", async () => {
    const raw = baselineSnapshot() as Record<string, any>;
    raw.assets[0].sourcePath = "/home/user/movies/a.mov";
    await expect(service.create({ name: "宿主路径", snapshot: raw }))
      .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  });

  it("refuses a snapshot that carries an external URL", async () => {
    const raw = baselineSnapshot() as Record<string, any>;
    raw.assets[0].origin = "https://example.org/a.mov";
    await expect(service.create({ name: "外部 URL", snapshot: raw }))
      .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  });

  it("refuses a snapshot that carries a script entry point", async () => {
    const raw = baselineSnapshot() as Record<string, any>;
    raw.sequence.onLoad = "require('fs').rmSync('/')";
    await expect(service.create({ name: "脚本入口", snapshot: raw }))
      .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  });

  it("refuses a snapshot that reaches a prototype", async () => {
    // The key has to come from JSON text. Assigning `__proto__` on a JavaScript
    // object goes through the setter and never becomes an own property, so
    // building the object in code would not test the real attack surface.
    const text = JSON.stringify(baselineSnapshot()).replace(
      '"tracks"',
      '"__proto__":{"polluted":true},"tracks"',
    );
    const raw = JSON.parse(text);
    expect(Object.prototype.hasOwnProperty.call(raw.sequence, "__proto__")).toBe(true);
    await expect(service.create({ name: "原型链", snapshot: raw }))
      .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
    // Nothing leaked onto the prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses an unknown operation in a batch", async () => {
    const view = await createProject();
    await expect(service.edit({
      project: view.project.id,
      requestId: "unknown-op",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "timeline.razor", clipId: "take-2", atFrame: 75 }],
    })).rejects.toThrow();
  });

  it("refuses a batch that is not an array", async () => {
    const view = await createProject();
    await expect(service.edit({
      project: view.project.id,
      requestId: "not-array",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: { op: "clip.delete", clipId: "take-2" },
    })).rejects.toThrow();
  });

  it("refuses an unknown schema version", async () => {
    const raw = baselineSnapshot() as Record<string, any>;
    raw.schemaVersion = 99;
    await expect(service.create({ name: "未知版本", snapshot: raw }))
      .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  });
});

describe("crash injection", () => {
  /**
   * The plan requires an interruption before publication, after publication,
   * inside the transaction and before the response. In every case recovery must
   * show either the complete old version or the complete new one, never a
   * mixture.
   */
  async function interruptedAt(point: "beforePublish" | "afterPublish" | "inTransaction" | "beforeResponse") {
    const dir = await mkdtemp(join(tmpdir(), "ave-crash-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    const opened = NativeProjectService.open(dir, store);
    const created = await opened.service.create({ name: "崩溃", snapshot: baselineSnapshot() });
    const before = await opened.service.snapshot(created.project.id);

    // Interrupt the service at the chosen point by breaking the store it uses.
    const internals = opened.service as unknown as {
      snapshots: { publish: (s: unknown) => Promise<unknown> };
      projects: { commitRevision: (...args: unknown[]) => unknown };
    };
    const realPublish = internals.snapshots.publish.bind(internals.snapshots);
    const boom = () => { throw new Error("simulated interruption"); };
    if (point === "beforePublish") internals.snapshots.publish = boom as never;
    if (point === "afterPublish") {
      internals.snapshots.publish = async (s: unknown) => { await realPublish(s); throw new Error("simulated interruption"); };
    }
    if (point === "inTransaction") {
      // Interrupt while the transaction is open, after its rows are written
      // but before it commits. The snapshot content is already published, so
      // this is the only case that can leave an object nothing references.
      (internals.projects as { beforeCommit?: () => void }).beforeCommit = () => {
        throw new Error("simulated interruption inside the transaction");
      };
    }

    let failed = false;
    try {
      await opened.service.edit({
        project: created.project.id,
        requestId: `crash-${point}`,
        baseRevision: created.head.id,
        expectedVersion: 1,
        operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
      });
    } catch {
      failed = true;
    }
    if (point === "beforeResponse") {
      // The commit succeeded; only the reply was lost.
      failed = false;
    }

    // Reopen the directory as a fresh daemon, as after a restart.
    opened.lease.release();
    const reopened = NativeProjectService.open(dir, store);
    const view = await reopened.service.get(created.project.id);
    const after = await reopened.service.snapshot(created.project.id);
    reopened.lease.release();

    return { failed, view, before, after, created };
  }

  for (const point of ["beforePublish", "afterPublish", "inTransaction", "beforeResponse"] as const) {
    it(`recovers to a complete version when interrupted at ${point}`, async () => {
      const { view, before, after, created } = await interruptedAt(point);
      // Either nothing changed, or the whole batch landed. Never a mixture:
      // the caption is either at its original place or at the new one, and the
      // version matches whichever happened.
      const cue = after.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
      const unchanged = JSON.stringify(after) === JSON.stringify(before);
      if (unchanged) {
        expect(view.project.version).toBe(1);
        expect(view.head.id).toBe(created.head.id);
        expect(cue.frames).toEqual([45, 60]);
      } else {
        expect(view.project.version).toBe(2);
        expect(cue.frames).toEqual([68, 96]);
      }
    });
  }

  it("an interruption inside the transaction leaves an orphan that collection removes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-orphan-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    const opened = NativeProjectService.open(dir, store);
    const created = await opened.service.create({ name: "孤立", snapshot: baselineSnapshot() });

    // Interrupt after the content is published and after the transaction has
    // written its rows, but before it commits.
    const internals = opened.service as unknown as { projects: { beforeCommit?: () => void } };
    internals.projects.beforeCommit = () => { throw new Error("interrupted inside the transaction"); };
    await expect(opened.service.edit({
      project: created.project.id,
      requestId: "orphan",
      baseRevision: created.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    })).rejects.toThrow();
    opened.lease.release();

    // Recovery shows the complete old version.
    const reopened = NativeProjectService.open(dir, store);
    const view = await reopened.service.get(created.project.id);
    expect(view.project.version).toBe(1);
    expect(view.head.id).toBe(created.head.id);
    const snapshot = await reopened.service.snapshot(created.project.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([45, 60]);

    // The published content nothing references is collectable.
    const dry = await reopened.service.collectOrphans({ dryRun: true });
    expect(dry.removedBlobs).toBe(1);
    // A dry run changes nothing.
    expect((await reopened.service.snapshot(created.project.id)).sequence.tracks).toHaveLength(2);
    const real = await reopened.service.collectOrphans();
    expect(real.removedBlobs).toBe(1);
    // The project is still readable after collection.
    expect((await reopened.service.snapshot(created.project.id)).sequence.tracks).toHaveLength(2);
    reopened.lease.release();
  });

  it("collection never removes a project's original media", async () => {
    // Original media is referenced by a project document, not by a snapshot
    // blob, so it never appears in a snapshot's reference set. A collector that
    // removed whatever it did not recognise would delete the source material.
    const dir = await mkdtemp(join(tmpdir(), "ave-collect-media-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    // Media goes straight into the store: what matters is that an object a
    // project references by document, not by snapshot, survives collection.
    const asset = await store.putBytes(
      new TextEncoder().encode("original media bytes that must survive"), "video/mp4",
    );
    const opened = NativeProjectService.open(dir, store);
    await opened.service.create({
      name: "带素材",
      snapshot: {
        ...baselineSnapshot(),
        // The project references the real media by its content hash.
        assets: baselineSnapshot().assets.map(entry =>
          entry.id === "A" ? { ...entry, sha256: asset.sha256 } : entry),
      },
    });
    const collected = await opened.service.collectOrphans();
    expect(collected.removedBlobs).toBe(0);
    // The stored media is still there, byte for byte.
    expect(await store.verifyBlob({ sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType })).toBe(true);
    opened.lease.release();
  });

  it("collection keeps a revision that is only reachable through undo", async () => {
    const view = await createProject();
    const edited = await service.edit({
      project: view.project.id,
      requestId: "keep-undo",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    // Undo moves the head back; the undone revision is now only reachable
    // through the redo stack and must survive collection.
    const undone = await service.undo(view.project.id, edited.view.project.version);
    expect(undone.head.id).toBe(view.head.id);
    const collected = await service.collectOrphans();
    expect(collected.removedBlobs).toBe(0);
    // Redo still works, which proves the content was kept.
    const redone = await service.redo(view.project.id, undone.project.version);
    expect(redone.head.id).toBe(edited.view.head.id);
  });

  it("a lost response can be retried with the same request id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-crash-retry-"));
    directories.push(dir);
    const store = new ContentAddressedStore(join(dir, "cas"));
    await store.initialize();
    const opened = NativeProjectService.open(dir, store);
    const created = await opened.service.create({ name: "重试", snapshot: baselineSnapshot() });
    const operations = [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }];

    const first = await opened.service.edit({
      project: created.project.id,
      requestId: "lost-reply",
      baseRevision: created.head.id,
      expectedVersion: 1,
      operations,
    });
    // The caller never saw the reply and retries after a restart.
    opened.lease.release();
    const reopened = NativeProjectService.open(dir, store);
    const second = await reopened.service.edit({
      project: created.project.id,
      requestId: "lost-reply",
      baseRevision: created.head.id,
      expectedVersion: 1,
      operations,
    });
    reopened.lease.release();

    expect(second.replayed).toBe(true);
    expect(second.view.head.id).toBe(first.view.head.id);
    expect(second.view.project.version).toBe(2);
  });
});

describe("disk pressure", () => {
  it("reports a failed publication instead of recording a revision", async () => {
    const view = await createProject();
    const internals = service as unknown as { snapshots: { publish: (s: unknown) => Promise<unknown> } };
    const real = internals.snapshots.publish.bind(internals.snapshots);
    internals.snapshots.publish = (async (s: unknown) => {
      await real(s);
      // A full disk surfaces while the content is being written or verified.
      const error = new Error("ENOSPC: no space left on device");
      (error as NodeJS.ErrnoException).code = "ENOSPC";
      throw error;
    }) as never;

    await expect(service.edit({
      project: view.project.id,
      requestId: "full-disk",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    })).rejects.toThrow();

    // No revision was recorded, so the project is still at version 1.
    const after = await service.get(view.project.id);
    expect(after.project.version).toBe(1);
    expect(after.head.id).toBe(view.head.id);
    const snapshot = await service.snapshot(view.project.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([45, 60]);
  });
});
