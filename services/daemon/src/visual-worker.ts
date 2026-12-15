import { createReadStream } from "node:fs";
import { copyFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import { editorFailure, type Asset, type JobResult, type WorkRequest } from "@ave/contracts";
import { sha256File, type ContentAddressedStore } from "@ave/cas";
import { protect } from "./protect.js";
import { maskThumbnail } from "./frame-sheet.js";
import type { FrameIndex } from "./frame-index.js";
import type { BlobRef, Job } from "@ave/contracts";
import { mediaInput, verifyMedia } from "./media.js";
import { binaries, run } from "./process.js";
import { checkOutput } from "./worker-output.js";
import type { WorkerContext, WorkerPlugin } from "./workers.js";

type VideoTask = Extract<WorkRequest, { range: unknown }>;
export function validateVideo(request: VideoTask, asset: Asset, project: string, assets: Asset[], lookup: (id: string) => Job) {
  const { range } = request;
  if (request.task !== "segment") {
    const job = lookup(request.maskJob);
    const task = job.input.kind === "worker" ? job.input.request : undefined;
    if (job.project !== project || task?.task !== "segment" || task.asset !== asset.id ||
        task.range.start !== range.start || task.range.end !== range.end || job.status !== "succeeded" || !job.result)
      editorFailure("INVALID_ARGUMENT", "掩码与目标素材或帧区间不匹配");
    const targets = new Set<number>();
    for (const ref of request.references ?? []) {
      if (ref.frame < range.start || ref.frame >= range.end || targets.has(ref.frame) ||
          !assets.find(a => a.id === ref.asset)?.info.video)
        editorFailure("INVALID_ARGUMENT", "参考帧位置重复或素材无效");
      targets.add(ref.frame);
    }
    return job.result.blob;
  }
  if (!request.anchors?.length && !request.subject) editorFailure("INVALID_ARGUMENT", "请指定主体或提供锚点");
  const seen = new Set<number>();
  for (const anchor of request.anchors ?? []) {
    if (anchor.frame < range.start || anchor.frame >= range.end || seen.has(anchor.frame) ||
        !anchor.points.some(p => p.foreground) ||
        anchor.points.some(p => p.x >= asset.info.width || p.y >= asset.info.height))
      editorFailure("INVALID_ARGUMENT", "请提供区间内的不重复锚点和有效前景坐标");
    seen.add(anchor.frame);
  }
}

async function maskResult(cas: ContentAddressedStore, ctx: WorkerContext, anchor: number): Promise<JobResult> {
  const { dir, frames, width, height, signal } = ctx;
  const mask = join(dir, "mask.gray");
  const size = width * height;
  await checkOutput(mask, size * frames);
  let selected = 0;
  for await (const data of createReadStream(mask, { signal })) {
    for (const sample of data) {
      if (sample === 255) selected++;
      else if (sample !== 0) editorFailure("QA_FAILED", "掩码不符合二值栅格约定");
    }
  }
  if (!selected) editorFailure("QA_FAILED", "没有找到目标主体");
  const jpeg = await maskThumbnail(join(dir, "source.rgb"), mask, width, height, anchor, signal);
  return {
    blob: await cas.importFile(mask, "application/x-ave-mask"),
    worker: { summary: frames + " 帧 · " + selected + " 个前景像素", frames, thumbnail: await cas.putBytes(jpeg, "image/jpeg") },
  };
}

export async function visual(
  cas: ContentAddressedStore, asset: Asset, plugin: WorkerPlugin, ctx: WorkerContext, request: VideoTask,
  assets: Asset[], index: FrameIndex, mask?: BlobRef,
): Promise<JobResult> {
  const { dir, frames, width, height, signal, step } = ctx;
  const { start, end } = request.range;
  const capacity = await statfs(dir, { bigint: true });
  const pixels = width * height * frames;
  const refs = request.task === "segment" ? 0 : (request.references?.length ?? 0);
  const required = pixels * 16 + refs * width * height * 3;
  if (!Number.isSafeInteger(required) || BigInt(required) > capacity.bavail * capacity.bsize)
    editorFailure("RESOURCE_EXHAUSTED", "磁盘空间不足，请缩小处理区间或释放空间");
  step("逐帧解码原片");
  const source = join(dir, "source.rgb");
  await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", ...mediaInput, "-i", cas.pathFor(asset.editSource ?? asset.source),
    "-map", "0:V:0", "-vf", "trim=start_frame=" + start + ":end_frame=" + end, "-pix_fmt", "rgb24",
    "-fps_mode", "passthrough", "-threads", "2", "-f", "rawvideo", source,
  ], { signal, timeout: 3600_000 });
  await checkOutput(source, pixels * 3);
  const original = await sha256File(source);
  if (request.task !== "segment") {
    if (!mask || !await cas.verifyBlob(mask)) editorFailure("QA_FAILED", "找不到经过验证的掩码");
    await copyFile(cas.pathFor(mask), join(dir, "mask.gray"));
    for (const [i, ref] of (request.references ?? []).entries()) {
      const still = assets.find(a => a.id === ref.asset)!;
      if (!await verifyMedia(cas, still)) editorFailure("QA_FAILED", "参考素材已损坏");
      const target = join(dir, "reference-" + i + ".rgb");
      await run(binaries.ffmpeg, [
        "-nostdin", "-v", "error", "-xerror", ...mediaInput, "-i", cas.pathFor(still.editSource ?? still.source),
        "-map", "0:V:0", "-frames:v", "1", "-vf", "scale=" + width + ":" + height + ",format=rgb24", "-threads", "1", "-f", "rawvideo", target,
      ], { signal });
      await checkOutput(target, width * height * 3);
    }
  } else if (plugin.id === "sam2" && !request.anchors?.length) editorFailure("INVALID_ARGUMENT", "SAM 2 需要像素锚点");
  const clock = request.task === "segment" ? null :
    await index.clock(asset, cas.pathFor(asset.source), request.range, signal);
  step(plugin.label);
  const execution = await plugin.execute(ctx);
  signal.throwIfAborted();
  step("逐帧验证输出");
  if (original !== await sha256File(source)) editorFailure("QA_FAILED", "模型修改了源栅格");
  if (request.task === "segment") return maskResult(cas, ctx, (request.anchors?.[0].frame ?? start) - start);
  if (!clock || !mask || await sha256File(join(dir, "mask.gray")) !== mask.sha256)
    editorFailure("QA_FAILED", "模型修改了保护区");
  const result = await protect(cas, ctx, clock);
  if (execution && result.worker) {
    result.worker.inferredFrames = execution.inferredFrames;
    result.worker.summary += " · " + (execution.inferredFrames ? "推理 " + execution.inferredFrames + " 帧" : "仅回贴参考帧");
  }
  return result;
}
