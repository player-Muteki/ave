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

  it("refuses media the caller never registered", async () => {
    const unregistered = nativeDispatcher(service, async () => ({
      document, hash: sha256Bytes(document), assets: [],
    }));
    await expect(unregistered(owner(), "native.migration.execute", { project: PROJECT, name: "未登记" }))
      .rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });
});
