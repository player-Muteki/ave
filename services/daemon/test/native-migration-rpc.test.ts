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
  legacyAssets: [],
});

/** Where a backup for this run is recorded, so a result can name it. */
const backups: { directory: string; media: number }[] = [];
const backup = async (read: LegacyRevisionSource) => {
  // The real backup writes and re-reads the document; this stand-in records
  // that it was asked, so the dispatcher's own rules can be checked without a
  // content store. `native-backup.test.ts` covers the backup itself.
  const directory = join(root, "backups", backups.length.toString());
  backups.push({ directory, media: read.legacyAssets.length });
  return { directory, document: read.document, media: read.legacyAssets.length };
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-migrate-rpc-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const { DatabaseSync } = await import("node:sqlite");
  service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
  dispatch = nativeDispatcher(service, async () => source(), backup);
});

afterEach(async () => {
  await service.drain();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A minimal valid snapshot, for a project no migration produced. */
function snapshotOf() {
  return {
    format: "ave", schemaVersion: 1,
    assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1", size: [320, 180], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }] }],
    },
    constraints: [], annotations: [],
  };
}

/**
 * A legacy project with a conversation about it, as it exists before a
 * migration. The conversation tables reference the project row, so the project
 * has to be there first, exactly as it would be on a real workstation.
 */
async function legacyProjectWith(
  root: string,
  messages: { kind: "user" | "assistant" | "tool" | "review" | "notice"; text: string; tool?: string; status?: string }[],
): Promise<{ project: string; branch: string }> {
  const { Store } = await import("../src/store.js");
  const { Conversations } = await import("../src/pi/conversations.js");
  const store = new Store(root);
  const project = randomUUID();
  const branch = randomUUID();
  // The conversation tables reference the project row, so it is written
  // directly: this fixture is about the history, not about how a project is
  // created.
  store.db.prepare("INSERT INTO projects VALUES(?,?,?)").run(
    project, Date.now(), JSON.stringify({
      id: project, name: "旧工程", updatedAt: Date.now(), version: 1, notify: false,
      activeBranch: branch, branches: [{ id: branch, name: "主线", head: randomUUID(), fork: null }],
      redo: {}, cursor: { frame: 0, selection: [] },
    }),
  );
  const log = new Conversations(store);
  const turn = log.begin(project, branch, { text: "把片头剪掉", mode: "edit" });
  for (const message of messages) log.message(turn, message as never);
  store.close();
  return { project, branch };
}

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
      document, hash: "b".repeat(64), assets: ASSETS, legacyAssets: [],
    }), backup);
    await expect(tampered(owner(), "native.migration.execute", { project: PROJECT, name: "被改过" }))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("refuses when the report found something it cannot carry", async () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const withTransition = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), assets: ASSETS, legacyAssets: [],
    }), backup);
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
      document: changed, hash: sha256Bytes(changed), assets: ASSETS, legacyAssets: [],
    }), backup);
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

  it("shows the legacy tool history a migrated project came from", async () => {
    // A legacy conversation about the old project, recorded before migrating.
    const legacy = await legacyProjectWith(root, [
      { kind: "tool", tool: "ave_edit", text: "timeline.trim", status: "succeeded" },
      { kind: "assistant", text: "已剪掉片头。", status: "succeeded" },
    ]);

    const migrated = await dispatch(owner(), "native.migration.execute", {
      project: legacy.project, name: "带历史",
    });
    const nativeProject = (migrated.value as { project: { id: string } }).project.id;

    const history = await dispatch(viewer(), "native.migration.history", { project: nativeProject });
    const value = history.value as {
      legacyProject: string; absent: boolean; branch: string | null;
      messages: { kind: string; tool?: string; text: string }[];
    };
    expect(value.absent).toBe(false);
    expect(value.legacyProject).toBe(legacy.project);
    expect(value.branch).toBe(legacy.branch);
    // The tool history of the legacy project is shown as it was recorded.
    const tool = value.messages.find(message => message.kind === "tool");
    expect(tool?.tool).toBe("ave_edit");
    expect(tool?.text).toBe("timeline.trim");
  });

  it("says a project no migration produced has no legacy history", async () => {
    const created = await service.create({ name: "原生", snapshot: snapshotOf() });
    const history = await dispatch(viewer(), "native.migration.history", { project: created.project.id });
    const value = history.value as { absent: boolean; messages: unknown[] };
    // An absent history is stated, not shown as an empty conversation.
    expect(value.absent).toBe(true);
    expect(value.messages).toEqual([]);
  });

  it("carries no approval or review conclusion in the legacy history", async () => {
    const legacy = await legacyProjectWith(root, [
      { kind: "review", text: "自审通过", status: "succeeded" },
    ]);
    const migrated = await dispatch(owner(), "native.migration.execute", {
      project: legacy.project, name: "带自审",
    });
    const nativeProject = (migrated.value as { project: { id: string } }).project.id;
    // The legacy history is what was said, and it grants nothing in the new
    // project: the native project has no approval and no review conclusion.
    const head = await service.get(nativeProject);
    expect(JSON.stringify(head)).not.toContain("approval");
    const record = JSON.stringify(service.migrationOf(nativeProject));
    expect(record).not.toContain("approval");
    expect(record).not.toContain("verdict");
  });

  it("places a clip the user rendered in the legacy environment", async () => {
    // The transition the native model cannot represent, rendered in the old
    // environment into media the user registered. The migration places that
    // result and states what became uneditable.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const withPrerender = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), legacyAssets: [],
      assets: [...ASSETS, { id: "R", sha256: "c".repeat(64), legacyItem: 900, videoTimeBase: [1, 24000] as const }],
    }), backup);
    const result = await withPrerender(owner(), "native.migration.execute", {
      project: PROJECT, name: "预渲染",
      prerendered: [{
        legacyClip: 10, subject: "序列 7 视频轨 1 转场 dissolve", assetId: "R",
        // Twenty output frames at 24000/1001, in the rendered asset's own
        // 1/24000 time base: twenty source frames of 1001 ticks each. A
        // rendering is media, so its interval is measured in its own ticks.
        sourcePts: [0, 20020], frames: [0, 20],
        lostEditability: "溶解转场已烘焙进画面，无法再调整",
      }],
    });
    const value = result.value as { lostEditability: { subject: string; lost: string }[] };
    expect(value.lostEditability).toEqual([
      { subject: "片段 10", lost: "溶解转场已烘焙进画面，无法再调整" },
    ]);
  });

  it("refuses a prerender decision for a subject the report never raised", async () => {
    await expect(dispatch(owner(), "native.migration.execute", {
      project: PROJECT, name: "无依据",
      prerendered: [{
        legacyClip: 10, subject: "报告里没有这一项", assetId: "A",
        sourcePts: [0, 20020], frames: [0, 20], lostEditability: "无",
      }],
    })).rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("refuses a prerender that would move the clip it replaces", async () => {
    // The protocol is where a caller supplies these numbers, so the rule that a
    // rendering replaces a source rather than moving a clip is checked here too.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const withPrerender = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), legacyAssets: [],
      assets: [...ASSETS, { id: "R", sha256: "c".repeat(64), legacyItem: 900, videoTimeBase: [1, 24000] as const }],
    }), backup);
    await expect(withPrerender(owner(), "native.migration.execute", {
      project: PROJECT, name: "挪位",
      prerendered: [{
        legacyClip: 10, subject: "序列 7 视频轨 1 转场 dissolve", assetId: "R",
        sourcePts: [0, 20020], frames: [100, 120], lostEditability: "无",
      }],
    })).rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("refuses a prerender whose source interval is measured in frames", async () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const withPrerender = nativeDispatcher(service, async () => ({
      document: changed, hash: sha256Bytes(changed), legacyAssets: [],
      assets: [...ASSETS, { id: "R", sha256: "c".repeat(64), legacyItem: 900, videoTimeBase: [1, 24000] as const }],
    }), backup);
    await expect(withPrerender(owner(), "native.migration.execute", {
      project: PROJECT, name: "帧当 tick",
      prerendered: [{
        legacyClip: 10, subject: "序列 7 视频轨 1 转场 dissolve", assetId: "R",
        sourcePts: [0, 20], frames: [0, 20], lostEditability: "无",
      }],
    })).rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("refuses media the caller never registered", async () => {
    const unregistered = nativeDispatcher(service, async () => ({
      document, hash: sha256Bytes(document), assets: [], legacyAssets: [],
    }), backup);
    await expect(unregistered(owner(), "native.migration.execute", { project: PROJECT, name: "未登记" }))
      .rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });
});
