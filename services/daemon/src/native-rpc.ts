/**
 * The protocol v4 native-only dispatcher. Role checks happen before parsing or
 * dispatch; clients cannot declare a role or reach an unregistered method.
 */
import {
  EditorError,
  editorFailure,
  isNativeV4Method as isNativeMethod,
  nativeV4Operations as nativeOperations,
  nativeV4Permitted as nativePermitted,
  type NativeV4Input as NativeInput,
  type NativeV4Method as NativeMethod,
  type NativeV4Result as NativeResult,
  type Role,
} from "@ave/contracts";
import { ModelError } from "@ave/project-model";
import type { Actor } from "./devices.js";
import type { Assistant } from "./pi/assistant.js";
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

function pixelweaveCandidateResult<T extends { readonly candidate: Parameters<typeof candidateOf>[0] }>(
  result: T,
) {
  return { ...result, candidate: candidateOf(result.candidate) };
}

type NativeHandlers = {
  [M in NativeMethod]: (
    params: NativeInput<M>,
    actor: Actor,
    lifetime?: AbortSignal,
    body?: Uint8Array,
  ) => M extends "native.export.download" | "native.preview.download"
    ? Promise<{ metadata: NativeResult<M>; body: Uint8Array }>
    : NativeResult<M> | Promise<NativeResult<M>>;
};

/** General services are supplied by the daemon, never by a client payload. */
export interface NativeGeneral {
  activity(): unknown;
  invite(role: "viewer" | "operator"): unknown;
  revoke(device: string): void;
  listDevices(): unknown;
  listWorkers(): unknown;
  catalog(): unknown;
  prefer(preferred: string | null): unknown;
  login(method: "browser" | "device_code", signal?: AbortSignal): Promise<unknown>;
  cancelLogin(): void;
  logout(): unknown;
  subscribe(device: string, subscription: unknown): unknown;
}

export function nativeDispatcher(
  service: NativeProjectService,
  isCurrentActor?: (actor: Actor) => boolean,
  assistant?: Pick<Assistant, "askNative" | "stop" | "nativeLog">,
  general?: NativeGeneral,
) {
  function generalMethods() {
    if (!general) editorFailure("CAPABILITY_UNAVAILABLE", "此运行没有接入通用工作站服务");
    return general;
  }
  function nativeChat() {
    if (!assistant) editorFailure("CAPABILITY_UNAVAILABLE", "原生 Pi 会话未接入");
    return assistant;
  }
  function recheck(actor: Actor, message = "上传设备授权已失效") {
    if (isCurrentActor && !isCurrentActor(actor)) {
      editorFailure("PERMISSION_DENIED", message);
    }
  }
  const signalOf = (lifetime?: AbortSignal) => lifetime ?? new AbortController().signal;
  const pixelweaveAuthorization = (actor: Actor) =>
    () => recheck(actor, "PixelWeave 设备授权已失效");
  const handlers: NativeHandlers = {
    "workstation.activity": () => generalMethods().activity() as never,
    "notification.subscribe": (p, actor) => generalMethods().subscribe(actor.device, p) as never,
    "device.invite": p => generalMethods().invite(p.role) as never,
    "device.list": () => generalMethods().listDevices() as never,
    "device.revoke": p => { generalMethods().revoke(p.device); return null as never; },
    "worker.list": () => generalMethods().listWorkers() as never,
    "model.catalog": () => generalMethods().catalog() as never,
    "model.prefer": p => generalMethods().prefer(p.preferred) as never,
    "model.login": (p, _actor, lifetime) => generalMethods().login(p.method, lifetime) as never,
    "model.cancel": () => { generalMethods().cancelLogin(); return null as never; },
    "model.logout": () => generalMethods().logout() as never,
    "native.project.list": async p => {
      // The service lists only projects from its native store.
      return service.listProjects(p.offset).map(projectOf) as never;
    },
    "native.project.get": async p => {
      const view = await service.get(p.project);
      return projectOf(view) as never;
    },
    "native.project.rename": async p => projectOf(await service.updateMetadata(p.project,p.version,p.name)) as never,
    "native.project.archive": async p => projectOf(await service.updateMetadata(p.project,p.version)) as never,
    "native.project.attach": async (p,actor,lifetime) => projectOf(await service.attachMedia(p,actor.device,lifetime)) as never,
    "native.project.create": async p => {
      const view = await service.create({ name: p.name, snapshot: p.snapshot });
      return projectOf(view) as never;
    },
    "native.project.createFromMedia": async (p, actor, lifetime) => {
      const view = await service.createFromMedia({
        ...p,
        device: actor.device,
        ...(lifetime ? { signal: lifetime } : {}),
      });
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
        device: actor.device,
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
    "native.candidate.snapshot": async p => JSON.stringify(
      await service.candidateSnapshot(p.project, p.candidate),
    ) as never,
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
    "native.pixelweave.capabilities": (_p, actor) => {
      recheck(actor, "PixelWeave 设备授权已失效");
      return service.pixelweaveCapabilities() as never;
    },
    "native.pixelweave.observe": async (p, actor, lifetime) => pixelweaveCandidateResult(
      await service.pixelweaveObserveCandidate({
        ...p,
        actor,
        authorize: pixelweaveAuthorization(actor),
        signal: signalOf(lifetime),
      }),
    ) as never,
    "native.pixelweave.prepare": (p, actor, lifetime) => service.pixelweaveEditCandidate({
      ...p,
      stage: "prepare",
      actor,
      authorize: pixelweaveAuthorization(actor),
      signal: signalOf(lifetime),
    }) as never,
    "native.pixelweave.commit": async (p, actor, lifetime) => {
      const result = await service.pixelweaveEditCandidate({
        ...p,
        stage: "commit",
        actor,
        authorize: pixelweaveAuthorization(actor),
        signal: signalOf(lifetime),
      });
      if (result.stage !== "commit") editorFailure("WORKER_FAILED", "PixelWeave 提交返回了错误的阶段");
      return pixelweaveCandidateResult(result) as never;
    },
    "native.pixelweave.convert": async (p, actor, lifetime) => pixelweaveCandidateResult(
      await service.pixelweaveMediaTool({
        ...p,
        tool: "convert",
        actor,
        authorize: pixelweaveAuthorization(actor),
        signal: signalOf(lifetime),
      }),
    ) as never,
    "native.pixelweave.render": async (p, actor, lifetime) => pixelweaveCandidateResult(
      await service.pixelweaveMediaTool({
        ...p,
        tool: "render",
        actor,
        authorize: pixelweaveAuthorization(actor),
        signal: signalOf(lifetime),
      }),
    ) as never,
    "native.chat.ask": p => nativeChat().askNative({
      projectId: p.project, candidateId: p.candidate, candidateVersion: p.version, prompt: p.prompt,
    }),
    "native.chat.page": (p, actor) => {
      if (!service.listCandidates(p.project).some(candidate => candidate.id === p.candidate)) {
        editorFailure("NOT_FOUND", "没有这个候选");
      }
      const page = nativeChat().nativeLog.page(p.project, p.candidate, p.before);
      if (actor.role !== "owner") for (const message of page.messages) delete message.trace;
      return page;
    },
    "native.chat.stop": p => {
      const chat = nativeChat();
      const turn = chat.nativeLog.get(p.turn);
      if (turn.project !== p.project || turn.branch !== p.candidate) editorFailure("NOT_FOUND", "没有这轮会话");
      return chat.stop(turn.id);
    },
    "native.media.begin": (p, actor) => service.media.begin(actor, p, () => recheck(actor)) as never,
    "native.media.chunk": (p, actor, _lifetime, body) => service.media.chunk(
      actor, p, body ?? new Uint8Array(), () => recheck(actor),
    ) as never,
    "native.media.finish": (p, actor, lifetime) => service.media.finish(
      actor, p, () => recheck(actor), lifetime,
    ) as never,
    "native.media.abort": (p, actor) => service.media.abort(actor, p, () => recheck(actor)) as never,
    // Preview bytes are temporary and never double as an approved export.
    "native.preview.render": (p, actor, lifetime) => service.preview({
      project: p.project,
      device: actor.device,
      revision: p.revision,
      ...(p.range ? { range: p.range } : {}),
      format: p.format,
      ...(p.quality !== undefined ? { quality: p.quality } : {}),
      ...(p.burnCaptions !== undefined ? { burnCaptions: p.burnCaptions } : {}),
      ...(p.scale !== undefined ? { scale: p.scale } : {}),
      ...(lifetime ? { signal: lifetime } : {}),
      authorize() {
        if (isCurrentActor && !isCurrentActor(actor)) {
          editorFailure("PERMISSION_DENIED", "预览设备授权已失效");
        }
      },
    }) as never,
    "native.preview.download": (p, actor) => service.readPreviewChunk({
      id: p.id,
      project: p.project,
      device: actor.device,
      offset: p.offset,
      length: p.length,
      authorize() {
        if (isCurrentActor && !isCurrentActor(actor)) {
          editorFailure("PERMISSION_DENIED", "预览设备授权已失效");
        }
      },
    }) as never,
    // Requesting an export produces something to approve, never a file.
    "native.export.request": (p, actor) => service.requestExport({
      project: p.project,
      revision: p.revision,
      requester: actor,
      ...(p.range ? { range: p.range } : {}),
      format: p.format,
      ...(p.quality !== undefined ? { quality: p.quality } : {}),
      ...(p.burnCaptions !== undefined ? { burnCaptions: p.burnCaptions } : {}),
      ...(p.requestId !== undefined ? { requestId: p.requestId } : {}),
    }) as never,
    "native.export.list": (p, actor) => service.listExports({
      project: p.project,
      ...(p.offset !== undefined ? { offset: p.offset } : {}),
      actor,
    }) as never,
    "native.export.approve": (p, actor, lifetime) => service.approveExport({
      project: p.project, digest: p.digest, allow: p.allow,
      ...(lifetime ? { signal: lifetime } : {}),
      authorize(requester) {
        if (isCurrentActor && (!isCurrentActor(actor) || (requester && !isCurrentActor(requester)))) {
          editorFailure("PERMISSION_DENIED", "申请或批准导出的设备授权已失效");
        }
      },
    }) as never,
    "native.export.download": (p, actor) => service.readExportChunk({
      project: p.project, digest: p.digest, offset: p.offset, length: p.length,
      actor,
      authorize() {
        // The service binds an operator to its own request. Revoking that
        // operator must not revoke the workstation owner's independent access.
        if (isCurrentActor && !isCurrentActor(actor)) {
          editorFailure("PERMISSION_DENIED", "下载导出的设备授权已失效");
        }
      },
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
    body: Uint8Array = new Uint8Array(),
  ): Promise<{ value: unknown; body?: Uint8Array }> => {
    // The role is checked before the method is even recognised as native, so a
    // name a caller guessed cannot leak whether it exists.
    if (!isNativeMethod(name)) editorFailure("PERMISSION_DENIED", "当前设备没有执行此操作的权限");
    if (!nativePermitted(actor.role as Role, name)) {
      editorFailure("PERMISSION_DENIED", "当前设备没有执行此操作的权限");
    }
    // A binary request body has exactly one purpose: the next authenticated
    // media chunk. Downloads carry bodies only in responses.
    if (body.length && name !== "native.media.chunk") {
      editorFailure("INVALID_ARGUMENT", "请求参数无效");
    }
    const spec = nativeOperations[name];
    const input = spec.input.safeParse(params);
    if (!input.success) editorFailure("INVALID_ARGUMENT", "请求参数无效");
    const invoke = handlers[name] as (
      p: typeof input.data, a: Actor, l?: AbortSignal, b?: Uint8Array,
    ) => unknown;
    let result: unknown;
    try {
      result = await invoke(input.data, actor, lifetime, body);
    } catch (error) {
      // The pure model deliberately does not depend on the daemon's contract
      // package. Translate its public validation failures at this boundary;
      // unexpected implementation errors still remain INTERNAL.
      if (error instanceof ModelError) throw new EditorError(error.code, error.message);
      throw error;
    }
    if (name === "native.export.download" || name === "native.preview.download") {
      const chunk = result as { metadata: unknown; body: Uint8Array };
      return { value: spec.output.parse(chunk.metadata), body: chunk.body };
    }
    return { value: spec.output.parse(result) };
  };
}
