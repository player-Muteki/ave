import { openAsBlob } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { CredentialEntry } from "./credential-entry.js";
import { z } from "zod";
import { sha256Json } from "@ave/cas";
import { editorFailure, NameSchema, WorkerTaskSchema, type WorkRequest } from "@ave/contracts";
import type { WorkerContext, WorkerPlugin } from "./workers.js";

const spec = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
  label: NameSchema, revision: NameSchema, tasks: WorkerTaskSchema.array().min(1),
  cost: NameSchema.optional(),
  endpoint: z.string().max(512).refine(input => {
    try {
      const url = new URL(input);
      return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
        input === url.href && url.origin.length <= 180;
    } catch { return false; }
  }),
});
type Spec = z.output<typeof spec>;
type Authorize = (item: Spec) => Promise<string>;
const validKey = (value: string) => /^[\x21-\x7e]{1,16384}$/.test(value);

export function cloudConfig(input: unknown) {
  const result = spec.array().safeParse(input);
  if (!result.success || new Set(result.data.map(p => p.id)).size !== result.data.length)
    editorFailure("INVALID_ARGUMENT", "云端 Worker 配置无效或有重复标识");
  return result.data;
}

/** This interface is used only by the local CLI. Keys are scoped to an explicit
 * HTTPS endpoint. A changed endpoint cannot inherit a previous credential. */
export async function cloudSettings(root: string, path?: string) {
  let specs: Spec[] = [];
  if (path) {
    try { specs = cloudConfig(JSON.parse(await readFile(path, "utf8"))); }
    catch { editorFailure("INVALID_ARGUMENT", "无法加载本机云端 Worker 配置"); }
  }
  const entry = (item: Spec) => new CredentialEntry("AVE.Worker", sha256Json([root, item.id, item.endpoint]));
  return {
    plugins: cloudWorkers(specs, async item => {
      try { return await entry(item).getPassword() ?? ""; }
      catch { return editorFailure("CAPABILITY_UNAVAILABLE", "系统凭据库不可用"); }
    }),
    async set(id: string, key: string | null) {
      const item = specs.find(s => s.id === id);
      if (!item || (key !== null && !validKey(key))) editorFailure("INVALID_ARGUMENT", "Worker 标识或密钥无效");
      try {
        if (key === null) await entry(item).deleteCredential();
        else await entry(item).setPassword(key);
      } catch { editorFailure("CAPABILITY_UNAVAILABLE", "无法更新系统凭据库"); }
    },
  };
}

function parameters(request: WorkRequest) {
  // Asset, project, worker, device and job identifiers stay on the workstation.
  const { asset: _asset, worker: _worker, ...rest } = request;
  if (!("maskJob" in rest)) return rest;
  const { maskJob: _mask, references, ...work } = rest;
  return { ...work, references: references?.map(ref => ({ frame: ref.frame })) };
}

async function inputs(item: Spec, ctx: WorkerContext) {
  const { request, width, height, fps, frames, dir } = ctx;
  const data = new FormData();
  const video = "range" in request;
  const manifest = JSON.stringify({ protocol: 2, revision: item.revision, request: parameters(request),
    ...(video ? { width, height, fps, frames } : {}) });
  if (Buffer.byteLength(manifest) > 2 ** 21) editorFailure("RESOURCE_EXHAUSTED", "云端任务标注过大");
  data.append("manifest", manifest);
  const names = !video ? ["audio.wav"] : request.task === "segment" ? ["source.rgb"] :
    ["source.rgb", "mask.gray", ...(request.references ?? []).map((_, i) => "reference-" + i + ".rgb")];
  let bytes = 0;
  for (const name of names) {
    const file = await openAsBlob(join(dir, name), { type: video ? "application/octet-stream" : "audio/wav" });
    data.append(name, file, name);
    bytes += file.size;
  }
  return { data, bytes };
}

function output(ctx: WorkerContext, bytes: number) {
  const { request, width, height, frames } = ctx;
  const pixels = width * height * frames;
  if (request.task === "segment")
    return { name: "mask.gray", mime: "application/octet-stream", max: pixels, exact: true };
  if (request.task === "generate" || request.task === "relight")
    return { name: "candidate.rgb", mime: "application/octet-stream", max: pixels * 3, exact: true };
  if (request.task === "transcribe")
    return { name: "transcript.json", mime: "application/json", max: 64 << 20, exact: false };
  return { name: "result.wav", mime: "audio/wav", max: bytes + (1 << 20), exact: false };
}

async function save(response: Response, ctx: WorkerContext, bytes: number, signal: AbortSignal, key: string) {
  const { name, mime, max, exact } = output(ctx, bytes);
  const file = join(ctx.dir, name);
  const part = file + ".part";
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty worker body");
  try {
    if (response.status !== 200 || response.redirected ||
        response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== mime ||
        Number(response.headers.get("content-length")) > max) throw new Error("Invalid worker response");
    let total = 0;
    const handle = await open(part, "wx", 0o600);
    try {
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > max) throw new Error("Oversize worker response");
        await handle.writeFile(value);
      }
    } finally { await handle.close(); }
    if (!total || exact && total !== max) throw new Error("Size mismatch");
    if (name === "transcript.json" && (await readFile(part, "utf8")).includes(key))
      throw new Error("Untrusted transcript");
    signal.throwIfAborted();
    await rename(part, file);
  } finally {
    await reader.cancel().catch(() => {});
    await rm(part, { force: true });
  }
}

export function cloudWorkers(items: Spec[], authorize: Authorize, send: typeof fetch = fetch): WorkerPlugin[] {
  return items.map(item => ({
    id: item.id, label: item.label, revision: sha256Json(item), tasks: [...item.tasks],
    scope: "cloud", destination: new URL(item.endpoint).origin, cost: item.cost,
    async execute(ctx: WorkerContext) {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(6 * 3600_000)]);
      signal.throwIfAborted();
      const token = await authorize(item);
      if (!validKey(token)) editorFailure("CAPABILITY_UNAVAILABLE", "请先在工作站配置该 Worker 的密钥");
      const { data, bytes } = await inputs(item, ctx);
      signal.throwIfAborted();
      ctx.step("发送已批准的输入，等待云端处理");
      try {
        // Never follow a redirect or automatically replay a paid invocation.
        const response = await send(item.endpoint, {
          method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal, body: data,
          headers: { Authorization: "Bearer " + token, Accept: output(ctx, bytes).mime },
        });
        await save(response, ctx, bytes, signal, token);
      } catch {
        ctx.signal.throwIfAborted();
        editorFailure("UPSTREAM_UNAVAILABLE", "云端任务未返回有效结果，请先向服务方核对执行状态");
      }
    },
  }));
}
