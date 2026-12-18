import { editorFailure, isMethod, operations, permitted, type Input, type Invitation, type Method, type Result } from "@ave/contracts";
import { BinaryReply } from "./transfers.js";
import type { Actor } from "./devices.js";
import type { Studio } from "./studio.js";

type Reply<T> = { value: T; body?: Uint8Array };
type Output<M extends Method> = M extends "download.chunk" ? BinaryReply<Result<M>> : Result<M>;
type Handlers = {
  [M in Method]: (params: Input<M>, actor: Actor, body: Uint8Array, lifetime?: AbortSignal) => Output<M> | Promise<Output<M>>;
};

interface NetworkControl {
  phones(): number;
  invite(role: Invitation["role"]): Invitation;
  revoke(device: string): void;
}

export function dispatcher(s: Studio, network: NetworkControl) {
  const handlers: Handlers = {
    "workstation.activity": () => ({ ...s.activity(), phones: network.phones() }),
    "project.list": p => s.listProjects(p.offset),
    "project.get": p => s.project(p.project),
    "project.create": p => s.createProject(p),
    "project.rename": p => s.rename(p.project, p.version, p.name),
    "project.archive": p => s.archive(p.project, p.version),
    "project.notify": p => s.notifications(p.project, p.version, p.enabled),
    "version.panel": p => s.panel.read(p),
    "version.draft": p => s.panel.draft(p),
    "version.capture": (p, a) => s.transfers.capture(a.device, p),
    "version.list": p => s.versions(p.project, p.offset),
    "version.checkout": p => s.checkoutVersion(p.project, p.version, [p.node]),
    "version.merge": p => s.checkoutVersion(p.project, p.version, p.nodes),
    "version.commit": p => s.commitVersion(p.project, p.version, p.label),
    "version.sync": p => s.syncVersions(p.project),
    "project.run": p => s.edit(p.project, p.version, p.commands, p.label),
    "project.navigate": p => s.navigate(p.project, p.version, p.direction),
    "branch.fork": p => s.fork(p.project, p.version, p.name, p.from, p.fresh),
    "branch.archive": p => s.archiveBranch(p.project, p.version, p.branch),
    "branch.switch": p => s.switchBranch(p.project, p.version, p.branch),
    "chat.page": (p, actor) => {
      const page = s.conversation(p.project, p.branch, p.before);
      if (actor.role === "viewer") for (const message of page.messages) delete message.trace;
      return page;
    },
    "chat.ask": (p, actor) => {
      if (p.prompt.model && actor.role !== "owner") editorFailure("PERMISSION_DENIED", "请在工作站选择模型");
      return s.ask(p.project, p.version, p.prompt);
    },
    "chat.steer": p => s.steer(p.turn, p.text),
    "chat.stop": p => s.stop(p.turn),
    "review.list": p => s.reviews(p.project, p.branch, p.offset),
    "review.current": p => s.review.decision(s.project(p.project)),
    "review.decide": p => s.decide(p.project, p.version, p.choice, p.feedback),
    "job.list": p => s.jobs(p.project, p.offset),
    "job.get": p => s.job(p.job),
    "job.proxy": p => s.proxy(p.project, p.version, p.asset),
    "job.preview": p => s.preview(p.project, p.version, p.range),
    "job.export": p => s.exportFilm(p.project, p.version, p.options),
    "job.document": p => s.exportDocument(p.project, p.version, p.command),
    "job.approve": p => s.approve(p.job, p.digest, p.allow),
    "job.cancel": p => s.cancel(p.job),
    "cut.current": () => s.currentCut(),
    "cut.enter": p => s.enterCut(p.project, p.version, p.mode, p.cursor),
    "cut.save": (p, a) => s.transfers.saveCut(a.device, p),
    "cut.discard": p => s.discardCut(p.project, p.lease),
    "upload.begin": (p, a) => s.transfers.begin(a.device, p),
    "upload.chunk": (p, a, body) => s.transfers.chunk(a.device, p, body),
    "upload.abort": (p, a) => s.transfers.abort(a.device, p.upload),
    "upload.finish": (p, a) => s.transfers.finish(a.device, p),
    "voice.transcribe": (p, a) => s.transfers.voice(a.device, p),
    "download.chunk": (p, a) => s.transfers.read(a, p),
    "notification.subscribe": (p, actor) => s.push.set(actor.device, p),
    "device.invite": p => network.invite(p.role),
    "device.list": () => s.devices.list(),
    "device.revoke": p => { network.revoke(p.device); return null; },
    "worker.list": () => s.workers.catalog(),
    "model.catalog": () => s.models.catalog(),
    "model.prefer": p => s.models.prefer(p.preferred),
    "model.login": (p, _actor, _body, lifetime) => s.models.login(p.method, lifetime),
    "model.cancel": () => { s.models.cancelLogin(); return null; },
    "model.logout": () => s.models.logout(),
  };

  return async (actor: Actor, name: string, params: unknown, body: Uint8Array, lifetime?: AbortSignal): Promise<Reply<unknown>> => {
    if (!isMethod(name) || !permitted(actor.role, name)) editorFailure("PERMISSION_DENIED", "当前设备没有执行此操作的权限");
    const spec = operations[name];
    const input = spec.input.safeParse(params);
    if (!input.success || (name !== "upload.chunk" && body.length)) editorFailure("INVALID_ARGUMENT", "请求参数无效");
    // The same registry selects the parser, role check, handler and output schema.
    const invoke = handlers[name] as Handlers[Method] & ((p: typeof input.data, a: Actor, b: Uint8Array, lifetime?: AbortSignal) => unknown);
    const result = await invoke(input.data, actor, body, lifetime);
    if (result instanceof BinaryReply) return { value: spec.output.parse(result.value), body: result.body };
    return { value: spec.output.parse(result) };
  };
}
