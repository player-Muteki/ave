/**
 * P7: the migration methods on the version 3 surface.
 *
 * A migration is addressed by the legacy project's own identifiers, never by a
 * path, and executing one creates a native project without writing anything
 * into the legacy one. These checks cover the role matrix, the refusal when
 * this build has no way to read a legacy revision, and the end-to-end run
 * against the committed fixture.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import type { LegacyRevisionSource } from "../src/native/legacy-migration-service.js";
import baselineV3 from "../../../conformance/v3/access.json";

const FIXTURE = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url);
const document = new Uint8Array(readFileSync(FIXTURE));

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let service: NativeProjectService;
let dispatch: ReturnType<typeof nativeDispatcher>;

/** The media the fixture references, as a legacy revision would record it. */
const ASSETS = [{
  id: "A", sha256: "a".repeat(64), legacyItem: 8,
  videoTimeBase: [1, 24000] as const, audioRate: 48000,
}];

const source = (): LegacyRevisionSource => ({
  document, hash: sha256Bytes(document), assets: ASSETS,
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-migrate-rpc-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const { DatabaseSync } = await import("node:sqlite");
  service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
  dispatch = nativeDispatcher(service, async () => source());
});

afterEach(async () => {
  await service.drain();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const owner = () => ({ role: "owner" as const, device: randomUUID() });
const viewer = () => ({ role: "viewer" as const, device: randomUUID() });
const PROJECT = randomUUID();
const REVISION = randomUUID();

describe("the migration methods follow the role matrix", () => {
  it("lets a viewer read a report", async () => {
    const result = await dispatch(viewer(), "native.migration.report", { project: PROJECT });
    const report = result.value as { lossless: boolean; counts: { unsupported: number } };
    expect(report.counts.unsupported).toBe(0);
    expect(report.lossless).toBe(false);
  });

  it("refuses to execute a migration for a viewer, before parsing", async () => {
    await expect(dispatch(viewer(), "native.migration.execute", null))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("refuses to execute a migration for an operator", async () => {
    await expect(dispatch({ role: "operator" as const, device: randomUUID() }, "native.migration.execute", null))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("keeps both methods in the reviewed baseline", () => {
    expect(baselineV3.viewer).toContain("native.migration.report");
    expect(baselineV3.owner).toContain("native.migration.execute");
    expect(baselineV3.operator).not.toContain("native.migration.execute");
  });
});

describe("a migration is addressed by identifiers, never by a path", () => {
  it("refuses a parameter that names a file", async () => {
    // The contract is strict: a path cannot even be expressed.
    for (const params of [
      { project: PROJECT, path: "/tmp/other.fcproj" },
      { project: PROJECT, document: "/tmp/other.fcproj" },
      { project: PROJECT, file: "../other.fcproj" },
    ]) {
      await expect(dispatch(owner(), "native.migration.report", params))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });

  it("refuses a project that is not a uuid", async () => {
    await expect(dispatch(owner(), "native.migration.report", { project: "/etc/passwd" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses to serve a migration when this build cannot read a legacy revision", async () => {
    const without = nativeDispatcher(service);
    await expect(without(owner(), "native.migration.report", { project: PROJECT }))
      .rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });
});

describe("executing a migration creates a native project", () => {
  it("produces a project whose frames match the legacy one", async () => {
    const result = await dispatch(owner(), "native.migration.execute", {
      project: PROJECT, revision: REVISION, name: "迁移结果",
    });
    const value = result.value as {
      project: { id: string; name: string };
      legacyFrames: number; nativeFrames: number;
      legacyCuts: number[]; nativeCuts: number[];
      migratorVersion: string;
    };
    expect(value.project.name).toBe("迁移结果");
    expect(value.legacyFrames).toBe(40);
    expect(value.nativeFrames).toBe(40);
    expect(value.legacyCuts).toEqual([20]);
    expect(value.nativeCuts).toEqual([20]);
    expect(value.migratorVersion).toBe("1");

    // The project really exists in the native store.
    const stored = await service.get(value.project.id);
    expect(stored.project.name).toBe("迁移结果");
  });

  it("does not change the legacy document", async () => {
    const before = sha256Bytes(document);
    await dispatch(owner(), "native.migration.execute", { project: PROJECT, name: "不改旧工程" });
    expect(sha256Bytes(document)).toBe(before);
  });

  it("refuses a legacy revision whose document no longer matches its hash", async () => {
    const tampered = nativeDispatcher(service, async () => ({
      document, hash: "b".repeat(64), assets: ASSETS,
    }));
    await expect(tampered(owner(), "native.migration.execute", { project: PROJECT, name: "被改过" }))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("refuses when the report found something it cannot carry", async () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const withTransition = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), assets: ASSETS,
    }));
    await expect(withTransition(owner(), "native.migration.execute", { project: PROJECT, name: "有转场" }))
      .rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("records where the new project came from", async () => {
    const result = await dispatch(owner(), "native.migration.execute", {
      project: PROJECT, revision: REVISION, name: "有来源记录",
    });
    const value = result.value as { project: { id: string } };
    const record = service.migrationOf(value.project.id);
    expect(record).toBeDefined();
    // The hash of the document that was read, and the migrator that read it.
    expect(record!.sourceSha256).toBe(sha256Bytes(document));
    expect(record!.migratorVersion).toBe("1");
    // Which legacy revision it came from, and what every object became.
    expect(record!.legacyProject).toBe(PROJECT);
    expect(record!.legacyRevision).toBe(REVISION);
    expect(record!.mapping.length).toBeGreaterThan(0);
    expect(record!.mapping.every(entry => entry.legacy.length > 0)).toBe(true);
    // The comparison the plan requires.
    expect(record!.legacyFrames).toBe(40);
    expect(record!.nativeFrames).toBe(40);
    expect(record!.legacyCuts).toEqual([20]);
    expect(record!.nativeCuts).toEqual([20]);
    // The audio length on each side, at the sequence's own rate.
    expect(record!.legacySamples).toBe(80080);
    expect(record!.nativeSamples).toBe(80080);
  });

  it("carries no approval and no review conclusion", async () => {
    const result = await dispatch(owner(), "native.migration.execute", {
      project: PROJECT, name: "不继承",
    });
    const value = result.value as { project: { id: string } };
    // A legacy approval or a passed self-review says nothing about a native
    // project, which has different objects and a different revision chain.
    const record = JSON.stringify(service.migrationOf(value.project.id));
    for (const word of ["approval", "granted", "verdict", "selfReview"]) {
      expect(record, word).not.toContain(word);
    }
    const head = await service.get(value.project.id);
    expect(head.head.actor).toBe("owner");
    expect(JSON.stringify(head)).not.toContain("approval");
  });

  it("returns the project an interrupted migration already produced", async () => {
    const first = await dispatch(owner(), "native.migration.execute", {
      project: PROJECT, name: "第一次",
    });
    const firstValue = first.value as { project: { id: string }; resumed: boolean };
    expect(firstValue.resumed).toBe(false);

    // The same source and the same migrator: the migration is identified by
    // that pair, so a repeat returns what was committed instead of making a
    // second project.
    const second = await dispatch(owner(), "native.migration.execute", {
      project: PROJECT, name: "第二次",
    });
    const secondValue = second.value as { project: { id: string; name: string }; resumed: boolean };
    expect(secondValue.resumed).toBe(true);
    expect(secondValue.project.id).toBe(firstValue.project.id);
    // The first run's name stands: a resumed migration does not rename it.
    expect(secondValue.project.name).toBe("第一次");
    expect(service.listProjects()).toHaveLength(1);
  });

  it("makes a new project for a document a different hash", async () => {
    await dispatch(owner(), "native.migration.execute", { project: PROJECT, name: "A" });
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].items[0].name = "改名";
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const other = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), assets: ASSETS,
    }));
    const result = await other(owner(), "native.migration.execute", { project: PROJECT, name: "B" });
    expect((result.value as { resumed: boolean }).resumed).toBe(false);
    expect(service.listProjects()).toHaveLength(2);
  });

  it("refuses to resume a record another migrator version wrote", async () => {
    await dispatch(owner(), "native.migration.execute", { project: PROJECT, name: "旧版本" });
    const { MigrationRecordStore, resumable } = await import("../src/native/migration-records.js");
    const { DatabaseSync } = await import("node:sqlite");
    const store = new MigrationRecordStore(new DatabaseSync(join(root, "ave.sqlite")));
    const record = store.all()[0]!;
    // The record this build wrote can be resumed.
    expect(resumable(record)).toBe(true);
    // A record another migrator version wrote may read the same document
    // differently, so it is refused rather than reused.
    expect(() => resumable({ ...record, migratorVersion: "999" })).toThrowError(
      expect.objectContaining({ code: "NEEDS_RECONCILIATION" }),
    );
  });

  it("refuses a record that names a project which does not exist", async () => {
    // The record table references the project it describes, so a record can
    // never point at a project that was not registered.
    await dispatch(owner(), "native.migration.execute", { project: PROJECT, name: "有工程" });
    const { MigrationRecordStore } = await import("../src/native/migration-records.js");
    const { DatabaseSync } = await import("node:sqlite");
    const store = new MigrationRecordStore(new DatabaseSync(join(root, "ave.sqlite")));
    const record = store.all()[0]!;
    expect(() => store.record({ ...record, project: randomUUID() })).toThrow(/FOREIGN KEY/);
  });

  it("refuses media the caller never registered", async () => {
    const unregistered = nativeDispatcher(service, async () => ({
      document, hash: sha256Bytes(document), assets: [],
    }));
    await expect(unregistered(owner(), "native.migration.execute", { project: PROJECT, name: "未登记" }))
      .rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });
});
