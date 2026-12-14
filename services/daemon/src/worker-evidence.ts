import { z } from "zod";
import type { ContentAddressedStore } from "@ave/cas";
import { verifyMedia } from "./media.js";
import { IdSchema, editorFailure, type Asset, type BlobRef, type Job, type Project } from "@ave/contracts";
import { FrameOptions, frameSheet } from "./frame-sheet.js";

const Inspection = FrameOptions.extend({ job: IdSchema });
export type Inspection = z.input<typeof Inspection>;

// Report empty samples as such. An occlusion may be intentional. Only the
// chosen frames are read, in bounded chunks, in original display coordinates.
async function bounds(cas: ContentAddressedStore, file: BlobRef, asset: Asset,
  start: number, frames: number[], signal?: AbortSignal) {
  const { width, height } = asset.info;
  const area = width * height;
  const result = [];
  for (const frame of frames) {
    let left = width, top = height, right = -1, bottom = -1, pixels = 0;
    for (let at = 0; at < area;) {
      signal?.throwIfAborted();
      const data = await cas.readChunk(file, BigInt(area * (frame - start) + at), BigInt(Math.min(area - at, 512 * 1024)));
      for (let i = 0; i < data.length; i++) {
        if (data[i] === 0) continue;
        const x = (at + i) % width, y = Math.floor((at + i) / width);
        left = Math.min(left, x); top = Math.min(top, y);
        right = Math.max(right, x); bottom = Math.max(bottom, y);
        pixels++;
      }
      at += data.length;
    }
    const box = pixels ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null;
    result.push({ frame, pixels, box });
  }
  return result;
}

export async function inspectWorker(cas: ContentAddressedStore, project: Project, value: Inspection,
  lookup: (id: string) => Job, signal?: AbortSignal) {
  const { job: id, ...query } = Inspection.parse(value);
  const job = lookup(id);
  if (job.project !== project.id) editorFailure("NOT_FOUND", "找不到本项目的模型任务");
  if (job.input.kind !== "worker" || !("range" in job.input.request) || job.status !== "succeeded" || !job.result)
    editorFailure("WORKFLOW_STATE", "请提供已完成的视觉任务");
  const request = job.input.request;
  const asset = project.assets.find(a => a.id === request.asset);
  if (!asset) editorFailure("ASSET_NOT_FOUND", "当前版本中没有原片");
  const { start, end } = request.range;
  if (query.frames?.some(n => n < start || n >= end) || (query.range && (query.range.start < start || query.range.end > end)))
    editorFailure("INVALID_ARGUMENT", "请使用模型处理区间内的原片帧编号");
  if (!query.range && !query.frames) query.range = request.range;
  const { blob, qa, worker } = job.result;
  if (!await verifyMedia(cas, asset) || !await cas.verifyBlob(blob))
    editorFailure("ARTIFACT_HASH_MISMATCH", "原片或模型产物完整性校验失败");
  const segment = request.task === "segment";
  if (worker?.frames !== end - start || (segment ? Number(blob.bytes) !== (end - start) * asset.info.width * asset.info.height
    : !qa?.video || qa.decodedFrames !== end - start)) editorFailure("QA_FAILED", "模型产物与目标帧数不一致");
  const file = cas.pathFor(blob);
  const source = await frameSheet(asset, cas.pathFor(asset.editSource ?? asset.source), query, signal, segment ? { file, start } : undefined);
  const details = { job: id, asset: asset.id, task: request.task, range: request.range, ...source.details };
  if (segment) {
    const mask = await bounds(cas, blob, asset, start, details.frames, signal);
    return { details: { ...details, views: ["mask overlay"], mask }, images: [source.image] };
  }
  const patch = await frameSheet(asset, file, {
    frames: details.frames.map(frame => frame - start), offset: 0, width: query.width,
  }, signal);
  return { details: { ...details, views: ["source", "protected result"] }, images: [source.image, patch.image] };
}
