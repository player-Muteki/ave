import { validateVideo, visual } from "./visual-worker.js";
import { checkOutput } from "./worker-output.js";
import { inspectWorker, type Inspection } from "./worker-evidence.js";
import { readFile } from "node:fs/promises";
import type { Staging } from "./staging.js";
import { join } from "node:path";
import {
  editorFailure, TranscriptSchema, WorkRequestSchema, WorkerSpecSchema, WorkerStatusSchema,
  type Asset, type Job, type JobInput, type JobResult, type Project, type Rate, type Revision,
  type Transcript, type WorkerTask, type WorkRequest,
} from "@ave/contracts";
import { sha256Json, type ContentAddressedStore } from "@ave/cas";
import { binaries, run } from "./process.js";
import { mediaInput, probe, verifyMedia } from "./media.js";
import { decodeCheck } from "./delivery.js";
import type { Studio } from "./studio.js";
import type { FrameIndex } from "./frame-index.js";

export type WorkerContext = {
  dir: string;
  request: WorkRequest;
  signal: AbortSignal;
  width: number;
  height: number;
  fps: Rate | null;
  frames: number;
  step(text: string): void;
};

// Only the trusted Daemon launcher can install workers. Models see task and
// asset IDs, never executables, URLs with credentials, paths or environment.
export type WorkerPlugin = {
  id: string;
  label: string;
  revision: string;
  tasks: WorkerTask[];
  execute(context: WorkerContext): Promise<void | { inferredFrames: number }>;
} & ({ scope: "local"; destination?: never; cost?: never } |
     { scope: "cloud"; destination: string; cost?: string });

function describe(plugin: WorkerPlugin) {
  const { id, label, revision, tasks, scope, destination, cost } = plugin;
  const fingerprint = sha256Json({ id, revision, tasks, scope, destination, cost });
  return WorkerSpecSchema.parse({ id, label, scope, destination, cost, fingerprint });
}

async function speech(dir: string, duration: number): Promise<Transcript> {
  const path = join(dir, "transcript.json");
  if (await checkOutput(path) > 64 * 1024 * 1024) editorFailure("RESOURCE_EXHAUSTED", "转写文本过长");
  const transcript = TranscriptSchema.parse(JSON.parse(await readFile(path, "utf8")));
  let last = 0;
  for (const word of transcript.words) {
    if (word.start < last || word.end < word.start || word.end > duration + 0.1)
      editorFailure("QA_FAILED", "词级时间戳与实际音频不符");
    last = word.start;
  }
  return transcript;
}

async function prepareAudio(source: string, dir: string, forSpeech: boolean, signal: AbortSignal) {
  const path = join(dir, "audio.wav");
  await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", ...mediaInput, "-i", source, "-map", "0:a:0", "-map_metadata", "-1",
    "-ar", forSpeech ? "16000" : "44100", "-ac", forSpeech ? "1" : "2", "-c:a", forSpeech ? "pcm_s16le" : "pcm_f32le",
    "-rf64", "auto", path,
  ], { signal, timeout: 3600_000 });
  return (await probe(path, signal)).duration;
}

export class Workers {
  private readonly verified = new Set<string>();

  constructor(
    private readonly studio: Studio, private readonly cas: ContentAddressedStore,
    private readonly index: FrameIndex, private readonly staging: Staging, private readonly plugins: WorkerPlugin[],
  ) {
    if (new Set(plugins.map(p => p.id)).size !== plugins.length) editorFailure("INVALID_ARGUMENT", "重复的模型标识");
    this.catalog();
  }

  catalog() {
    return this.plugins.map(plugin => {
      const spec = describe(plugin);
      return WorkerStatusSchema.parse({ ...spec, tasks: plugin.tasks, verified: this.verified.has(spec.fingerprint) });
    });
  }

  private select(request: WorkRequest, local = false) {
    const choices = this.plugins.filter(p => (!request.worker || p.id === request.worker) && p.tasks.includes(request.task));
    const plugin = choices.find(p => p.scope === "local") ?? (local ? undefined : choices[0]);
    if (!plugin) editorFailure("CAPABILITY_UNAVAILABLE", "没有为该任务配置模型");
    return plugin;
  }

  plan(project: Project, value: WorkRequest): JobInput {
    const request = WorkRequestSchema.parse(value);
    const plugin = this.select(request);
    const asset = project.assets.find(a => a.id === request.asset);
    if (!asset) editorFailure("ASSET_NOT_FOUND", "找不到要处理的素材");
    if ("range" in request) {
      validateVideo(request, asset, project.id, project.assets, id => this.studio.job(id));
      if (!asset.info.video || (asset.info.frames !== null && request.range.end > asset.info.frames))
        editorFailure("INVALID_ARGUMENT", "帧区间超出素材范围");
    } else if (!asset.info.audio) editorFailure("INVALID_ARGUMENT", "素材没有音轨");
    return { kind: "worker", worker: describe(plugin), request };
  }

  inspect(project: Project, query: Inspection, signal?: AbortSignal) {
    return inspectWorker(this.cas, project, query, id => this.studio.job(id), signal);
  }

  async thumbnail(job: Job) {
    const ref = job.result?.worker?.thumbnail;
    return ref ? await this.cas.readBytes(ref) : undefined;
  }

  async transcript(id: string, offset = 0) {
    const job = this.studio.job(id);
    if (job.input.kind !== "worker" || job.input.request.task !== "transcribe" || !job.result)
      editorFailure("WORKFLOW_STATE", "没有可用的语音转写");
    const data = JSON.parse((await this.cas.readBytes(job.result.blob)).toString());
    const { words, language } = TranscriptSchema.parse(data);
    const end = offset + 500;
    return { language, words: words.slice(offset, end), total: words.length, offset, next: end < words.length ? end : null };
  }

  async voice(source: string, signal: AbortSignal) {
    const request: WorkRequest = { task: "transcribe", asset: "00000000-0000-0000-0000-000000000000" };
    const plugin = this.select(request, true);
    const info = await probe(source, signal);
    if (!info.audio || info.video || !info.duration || info.duration > 180)
      editorFailure("INVALID_ARGUMENT", "请提交 3 分钟内的语音");
    const dir = await this.staging.create("voice");
    try {
      const duration = await prepareAudio(source, dir, true, signal);
      await plugin.execute({ request, dir, signal, width: 0, height: 0, fps: null, frames: 0, step() {} });
      const result = await speech(dir, duration);
      this.verified.add(describe(plugin).fingerprint);
      return result;
    } finally {
      await this.staging.release(dir);
    }
  }

  async execute(job: Job, revision: Revision, signal: AbortSignal, step: WorkerContext["step"]): Promise<JobResult> {
    if (job.input.kind !== "worker") editorFailure("INVALID_ARGUMENT", "任务类型错误");
    const { request, worker } = job.input;
    const plugin = this.select({ ...request, worker: worker.id });
    if (worker.fingerprint !== describe(plugin).fingerprint || (plugin.scope === "cloud" && !job.approval?.granted))
      editorFailure("PERMISSION_DENIED", "模型配置发生变动或缺少外发审批");
    const asset = revision.assets.find(a => a.id === request.asset);
    if (!asset || !await verifyMedia(this.cas, asset)) editorFailure("ASSET_NOT_FOUND", "原片缺失或损坏");
    const dir = await this.staging.create("model");
    const { width, height, fps } = asset.info;
    const frames = "range" in request ? request.range.end - request.range.start : 0;
    const ctx: WorkerContext = { dir, request, signal, width, height, fps, frames, step };
    try {
      const result = "range" in request
        ? await visual(this.cas, asset, plugin, ctx, request, revision.assets, this.index,
          validateVideo(request, asset, job.project, revision.assets, id => this.studio.job(id)))
        : await this.audio(plugin, asset, ctx);
      if (result.worker?.inferredFrames !== 0) this.verified.add(worker.fingerprint);
      return result;
    } catch (error) {
      this.verified.delete(worker.fingerprint);
      throw error;
    } finally {
      await this.staging.release(dir);
    }
  }

  private async audio(plugin: WorkerPlugin, asset: Asset, ctx: WorkerContext): Promise<JobResult> {
    const { request, dir, step, signal } = ctx;
    step("从素材解码音轨");
    const duration = await prepareAudio(this.cas.pathFor(asset.source), dir, request.task === "transcribe", signal);
    step(plugin.label);
    await plugin.execute(ctx);
    signal.throwIfAborted();
    if (request.task === "transcribe") {
      step("验证词级时间戳");
      const data = await speech(dir, duration);
      const blob = await this.cas.writeJson(data);
      return { blob, worker: { summary: data.language + " · " + data.words.length + " 词" } };
    }
    const output = join(dir, "result.wav");
    await checkOutput(output);
    step("验证音频时长与完整性");
    const qa = await decodeCheck(output, signal, { audio: true, frames: 0, duration });
    return { blob: await this.cas.importFile(output, "audio/wav"), qa, worker: { summary: plugin.label } };
  }
}
