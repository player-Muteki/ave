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

export function nativeDispatcher(service: NativeProjectService) {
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
