/**
 * P7: an older build cannot overwrite a native project.
 *
 * The plan requires a native project's later changes to stay in the new version
 * and forbids a downgraded application from overwriting the new database. The
 * two stores share one database file but not one set of tables, so this checks
 * what an older build actually does when it opens a database that already holds
 * native projects: it must read and write only its own tables, and leave the
 * native rows exactly as they were.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { Store } from "../src/store.js";

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-downgrade-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const SHA = "a".repeat(64);

function snapshot() {
  return {
    format: "ave", schemaVersion: 1,
    assets: [{ id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1", size: [320, 180], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }] }],
    },
    constraints: [], annotations: [],
  };
}

describe("a downgraded build leaves native projects alone", () => {
  it("keeps every native row after the legacy store opens and writes", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const native = NativeProjectService.open(root, cas);
    const created = await native.service.create({ name: "原生", snapshot: snapshot() });
    // A later change to the native project: this is what must survive.
    const edited = await native.service.edit({
      project: created.project.id, requestId: "r1",
      baseRevision: created.head.id, expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "c", atSourcePts: 20 }],
    });
    expect(edited.view.project.version).toBe(2);
    const before = {
      project: JSON.stringify(native.service.migrationOf(created.project.id) ?? null),
      revision: edited.view.head.id,
      version: edited.view.project.version,
    };
    native.lease.release();

    // An older build opens the same database and writes its own tables.
    const legacy = new Store(root);
    try {
      legacy.db.exec("BEGIN IMMEDIATE");
      legacy.db.prepare("INSERT INTO projects VALUES(?,?,?)").run(
        "00000000-0000-4000-8000-000000000001", Date.now(),
        JSON.stringify({ id: "00000000-0000-4000-8000-000000000001", name: "旧", version: 1 }),
      );
      legacy.db.exec("COMMIT");
    } finally {
      legacy.close();
    }

    // The native project and its later change are exactly as they were.
    const reopened = NativeProjectService.open(root, cas);
    const after = await reopened.service.get(created.project.id);
    expect(after.project.version).toBe(before.version);
    expect(after.head.id).toBe(before.revision);
    expect(JSON.stringify(reopened.service.migrationOf(created.project.id) ?? null)).toBe(before.project);
    // The split is still there: the edit was not rolled back or overwritten.
    const snapshotAfter = await reopened.service.snapshot(created.project.id, after.head.id);
    const clips = (snapshotAfter as { sequence: { tracks: { clips?: { id: string }[] }[] } })
      .sequence.tracks.flatMap(track => track.clips ?? []);
    expect(clips.length).toBe(2);
    reopened.lease.release();
  });

  it("does not let a legacy write reach a native table", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const native = NativeProjectService.open(root, cas);
    await native.service.create({ name: "原生", snapshot: snapshot() });
    native.lease.release();

    const legacy = new Store(root);
    try {
      // The legacy store creates its own tables and touches no native one.
      const tables = legacy.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'native_%'",
      ).all() as { name: string }[];
      // The tables exist because the native service made them; the legacy
      // store neither creates nor writes them.
      expect(tables.length).toBeGreaterThan(0);
      const before = legacy.db.prepare("SELECT COUNT(*) n FROM native_projects").get() as { n: number };
      legacy.db.exec("BEGIN IMMEDIATE");
      legacy.db.prepare("INSERT INTO projects VALUES(?,?,?)").run(
        "00000000-0000-4000-8000-000000000002", Date.now(), JSON.stringify({ id: "x", version: 1 }),
      );
      legacy.db.exec("COMMIT");
      const after = legacy.db.prepare("SELECT COUNT(*) n FROM native_projects").get() as { n: number };
      expect(after.n).toBe(before.n);
    } finally {
      legacy.close();
    }
  });
});
