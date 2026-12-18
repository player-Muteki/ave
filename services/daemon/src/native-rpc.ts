/**
 * The protocol version 3 dispatcher.
 *
 * Version 2 keeps its own dispatcher and its own handlers, unchanged. This one
 * serves the native methods. Keeping them apart is what lets an existing client
 * keep working while the native backend is adopted: a v2 client is never handed
 * a v3 payload, and a v3 client never reaches a legacy command.
 *
 * The role check happens here, before anything is parsed or dispatched. A
 * client cannot declare its own role, and a method it may not call is refused
 * before its parameters are looked at.
 */
import {
  editorFailure, isNativeMethod, nativeOperations, nativePermitted,
  type NativeInput, type NativeMethod, type NativeResult, type Role,
} from "@ave/contracts";
import type { Actor } from "./devices.js";
import type { NativeProjectService } from "./native/service.js";
import { migrateRevision, reportFor } from "./native/legacy-migration-service.js";
import type { LegacyRevisionSource } from "./native/legacy-migration-service.js";

/**
 * The service's view of a project, as the protocol carries it.
 *
 * The service keeps its own shape, with the project and its head as separate
 * objects. The protocol names them as one project with a current revision.
 * Translating here keeps the two from having to agree on internals.
 */
function projectOf(view: {
  project: { id: string; name: string; version: number; activeBranch: string };
  branches: readonly { id: string; name: string; head: string; fork: string | null; project?: string }[];
  head: { id: string; parent: string | null; contentHash: string; label: string; createdAt: number; actor: "owner" | "operator" | "pi" };
  canUndo: boolean;
  canRedo: boolean;
}) {
  return {
    id: view.project.id,
    name: view.project.name,
    version: view.project.version,
    activeBranch: view.project.activeBranch,
    // The stored branch carries the project it belongs to. The protocol
    // addresses a branch inside a project, so it does not repeat it.
    branches: view.branches.map(branch => ({
      id: branch.id, name: branch.name, head: branch.head, fork: branch.fork,
    })),
    revision: {
      id: view.head.id,
      parent: view.head.parent,
      contentHash: view.head.contentHash,
      label: view.head.label,
      createdAt: view.head.createdAt,
      actor: view.head.actor,
    },
    canUndo: view.canUndo,
    canRedo: view.canRedo,
  };
}

/** The service's view of a candidate, as the protocol carries it. */
function candidateOf(candidate: {
  id: string; name: string; baseRevision: string; head: string;
  version: number; status: "open" | "adopted" | "discarded"; adoptedAs: string | null;
}) {
  return {
    id: candidate.id,
    name: candidate.name,
    baseRevision: candidate.baseRevision,
    head: candidate.head,
    version: candidate.version,
    status: candidate.status,
    adoptedAs: candidate.adoptedAs,
  };
}

type NativeHandlers = {
  [M in NativeMethod]: (
    params: NativeInput<M>,
    actor: Actor,
    lifetime?: AbortSignal,
  ) => NativeResult<M> | Promise<NativeResult<M>>;
};

/**
 * Read the legacy revision a migration request names.
 *
 * The daemon resolves the identifiers itself: a caller names a project and a
 * revision, never a file. The media comes from the content-addressed store, so
 * a migration cannot be pointed at a project the daemon does not hold.
 */
export type LegacyRevisionResolver =
  (project: string, revision?: string) => Promise<LegacyRevisionSource>;

/** Take the backup a migration needs before it changes anything. */
export type LegacyBackup = (
  source: LegacyRevisionSource, project: string, revision: string,
) => Promise<{ directory: string; document: Uint8Array; media: number }>;

/**
 * A migration needs a legacy revision, and this build only serves one when the
 * daemon was given a way to read it. Without one the method is refused rather
 * than reaching for a path a caller might have supplied.
 */
async function resolveLegacy(
  legacy: LegacyRevisionResolver | undefined,
  project: string,
  revision?: string,
): Promise<LegacyRevisionSource> {
  if (!legacy) editorFailure("CAPABILITY_UNAVAILABLE", "此运行没有接入旧工程读取，迁移不可用");
  return legacy(project, revision);
}

export function nativeDispatcher(
  service: NativeProjectService,
  legacy?: LegacyRevisionResolver,
  backup?: LegacyBackup,
) {
  const handlers: NativeHandlers = {
    "native.project.list": async p => {
      // The service lists through its own store; there is no legacy project in it.
      return service.listProjects(p.offset).map(projectOf) as never;
    },
    "native.project.get": async p => {
      const view = await service.get(p.project);
      return projectOf(view) as never;
    },
    "native.project.create": async p => {
      const view = await service.create({ name: p.name, snapshot: p.snapshot });
      return projectOf(view) as never;
    },
    "native.project.snapshot": async p => {
      const snapshot = await service.snapshot(p.project, p.revision);
      return JSON.stringify(snapshot);
    },
    "native.project.edit": async (p, actor) => {
      const result = await service.edit({
        project: p.project,
        ...(p.branch ? { branch: p.branch } : {}),
        requestId: p.requestId,
        baseRevision: p.baseRevision,
        expectedVersion: p.expectedVersion,
        ...(p.label ? { label: p.label } : {}),
        operations: p.operations,
        // The caller's identity comes from the authenticated connection. A
        // request body cannot declare a role, so a client cannot promote
        // itself by sending one.
        actor: actor.role === "owner" ? "owner" : "operator",
      });
      return {
        project: projectOf(result.view),
        diff: result.apply.diff,
        affected: result.apply.affected.map(range => ({
          start: range.start.toString(), end: range.end.toString(), reason: range.reason,
        })),
        created: result.apply.created,
        replayed: result.replayed,
      } as never;
    },
    "native.project.navigate": async p => {
      const view = p.direction === "undo"
        ? await service.undo(p.project, p.version)
        : await service.redo(p.project, p.version);
      return projectOf(view) as never;
    },
    "native.project.revisions": async p => {
      return service.revisions(p.project).map(revision => ({
        id: revision.id,
        parent: revision.parent,
        contentHash: revision.contentHash,
        label: revision.label,
        createdAt: revision.createdAt,
        actor: revision.actor,
      })) as never;
    },
    "native.candidate.list": p => service.listCandidates(p.project).map(candidateOf) as never,
    "native.candidate.create": async p => {
      const created = await service.createCandidate(p.project, p.version, p.name);
      return candidateOf(created.candidate) as never;
    },
    "native.candidate.edit": async p => {
      const result = await service.editCandidate({
        project: p.project,
        candidate: p.candidate,
        requestId: p.requestId,
        expectedVersion: p.expectedVersion,
        ...(p.label ? { label: p.label } : {}),
        operations: p.operations,
      });
      return {
        project: projectOf(await service.get(p.project)),
        diff: result.apply.diff,
        affected: result.apply.affected.map(range => ({
          start: range.start.toString(), end: range.end.toString(), reason: range.reason,
        })),
        created: result.apply.created,
        replayed: result.replayed,
      } as never;
    },
    "native.candidate.status": p => service.candidateStatus(p.project, p.candidate) as never,
    "native.candidate.adopt": async p => {
      const adopted = await service.adoptCandidate(p.project, p.candidate, p.version, p.requestId);
      return projectOf(adopted.view) as never;
    },
    "native.candidate.discard": async p => candidateOf(await service.discardCandidate(p.project, p.candidate)) as never,
    // Requesting an export produces something to approve, never a file.
    "native.export.request": p => service.requestExport({
      project: p.project,
      revision: p.revision,
      ...(p.range ? { range: p.range } : {}),
      format: p.format,
      ...(p.quality !== undefined ? { quality: p.quality } : {}),
      ...(p.burnCaptions !== undefined ? { burnCaptions: p.burnCaptions } : {}),
    }) as never,
    "native.export.approve": p => service.approveExport({
      project: p.project, digest: p.digest, allow: p.allow,
    }) as never,
    "native.interchange": p => service.interchange(
      p.project, p.revision, p.format, p.range,
    ) as never,
    // A report reads a legacy revision and writes nothing.
    "native.migration.report": async p => {
      const source = await resolveLegacy(legacy, p.project, p.revision);
      const report = reportFor(source);
      return {
        sourceSha256: report.sourceSha256,
        schemaVersion: report.schemaVersion,
        generator: report.generator,
        lossless: report.lossless,
        counts: report.counts,
        entries: report.entries.map(entry => ({
          subject: entry.subject, kind: entry.kind, category: entry.category,
          reason: entry.reason,
          ...(entry.decision ? { decision: entry.decision } : {}),
        })),
      } as never;
    },
    // Executing a migration creates a native project. The legacy revision is
    // only read; nothing is written into the legacy project.
    "native.migration.execute": async p => {
      const source = await resolveLegacy(legacy, p.project, p.revision);
      // A migration is identified by the source it read and the migrator that
      // read it. An interrupted run that already registered its project
      // returns that project instead of making a second one.
      const previous = service.migratedFrom(source.hash);
      if (previous) {
        const view = await service.get(previous.project);
        return {
          project: projectOf(view),
          sourceSha256: previous.sourceSha256,
          migratorVersion: previous.migratorVersion,
          legacyFrames: previous.legacyFrames,
          nativeFrames: previous.nativeFrames,
          legacyCuts: previous.legacyCuts,
          nativeCuts: previous.nativeCuts,
          legacySamples: previous.legacySamples,
          nativeSamples: previous.nativeSamples,
          mapped: previous.mapping.length,
          resumed: true,
          // A resumed migration reports the backup the first run took.
          backup: { directory: previous.backupDirectory, media: previous.backupMedia },
          lostEditability: previous.lostEditability,
        } as never;
      }
      // The plan requires an older application to be able to open the legacy
      // project from a backup taken before the migration. A migration that
      // cannot take that backup does not run.
      if (!backup) editorFailure("CAPABILITY_UNAVAILABLE", "此运行没有接入迁移前备份，迁移不可用");
      const taken = await backup(source, p.project, p.revision ?? "active");
      const migrated = await migrateRevision(source, p.prerendered);
      const created = await service.create({
        name: p.name,
        snapshot: migrated.snapshot,
        // The new project records where it came from, in the same transaction
        // that registers it.
        origin: {
          sourceSha256: migrated.sourceSha256,
          legacyProject: p.project,
          legacyRevision: p.revision ?? "active",
          mapping: migrated.mapping.map(entry => ({
            legacy: entry.legacy, kind: entry.kind, native: entry.native,
            ...(entry.reason ? { reason: entry.reason } : {}),
          })),
          legacyFrames: migrated.legacyFrames,
          nativeFrames: migrated.nativeFrames,
          legacyCuts: migrated.legacyCuts,
          nativeCuts: migrated.nativeCuts,
          legacySamples: migrated.legacySamples,
          nativeSamples: migrated.nativeSamples,
          lostEditability: migrated.lostEditability,
          backupDirectory: taken.directory,
          backupMedia: taken.media,
          ...(p.prerendered ? { prerendered: p.prerendered } : {}),
        },
      });
      return {
        project: projectOf(created),
        sourceSha256: migrated.sourceSha256,
        migratorVersion: migrated.migratorVersion,
        legacyFrames: migrated.legacyFrames,
        nativeFrames: migrated.nativeFrames,
        legacyCuts: migrated.legacyCuts,
        nativeCuts: migrated.nativeCuts,
        legacySamples: migrated.legacySamples,
        nativeSamples: migrated.nativeSamples,
        mapped: migrated.mapping.length,
        resumed: false,
        lostEditability: migrated.lostEditability,
        backup: { directory: taken.directory, media: taken.media },
      } as never;
    },
    // The legacy tool history is shown, never copied into the native project.
    "native.migration.history": p => {
      const history = service.legacyHistory(p.project);
      if (!history) {
        // A project that no migration produced has no legacy history, and says
        // so rather than pretending the history is empty.
        return { legacyProject: null, absent: true, branch: null, messages: [], more: false } as never;
      }
      return {
        legacyProject: history.legacyProject,
        absent: false,
        branch: history.branch,
        messages: history.messages,
        more: history.more,
      } as never;
    },
  };

  return async (
    actor: Actor,
    name: string,
    params: unknown,
    lifetime?: AbortSignal,
  ): Promise<{ value: unknown }> => {
    // The role is checked before the method is even recognised as native, so a
    // name a caller guessed cannot leak whether it exists.
    if (!isNativeMethod(name)) editorFailure("PERMISSION_DENIED", "当前设备没有执行此操作的权限");
    if (!nativePermitted(actor.role as Role, name)) {
      editorFailure("PERMISSION_DENIED", "当前设备没有执行此操作的权限");
    }
    const spec = nativeOperations[name];
    const input = spec.input.safeParse(params);
    if (!input.success) editorFailure("INVALID_ARGUMENT", "请求参数无效");
    const invoke = handlers[name] as (
      p: typeof input.data, a: Actor, l?: AbortSignal,
    ) => unknown;
    const result = await invoke(input.data, actor, lifetime);
    return { value: spec.output.parse(result) };
  };
}
