import { join } from "node:path";
import { z } from "zod";
import {
  audioExport, editorFailure, isStill, type ExportOptions, type Job, type JobResult,
  type QualityReport, type Revision,
} from "@ave/contracts";
import { ContentAddressedStore } from "@ave/cas";
import { FilmCraft } from "./filmcraft.js";
import { mediaInput, mediaType, probe, seconds, verifyMedia } from "./media.js";
import { binaries, run, runFilmCraft } from "./process.js";
import { DecodeTiming, timingOptions, type Expected } from "./decode-timing.js";
import { measureProgram } from "./loudness.js";
import { validateSidecar } from "./subtitles.js";
import { deliverDocument } from "./export-document.js";
import { guardMemory, renderMemory } from "./resource-budget.js";

const renderTimeout = 24 * 3600_000;
const extensions = { h264: ".mp4", hevc: ".mp4", prores: ".mov", wav: ".wav", flac: ".flac" };

async function encodeHevcInSoftware(tmp: string, signal: AbortSignal) {
  const result = await runFilmCraft([
    "--compact", "--data-dir", tmp, "exec", "export.formats", "{}",
  ], { cwd: tmp, signal });
  const formats = z.array(z.object({ id: z.string(), available: z.boolean() })).parse(JSON.parse(result.toString()));
  return !formats.some(f => f.id === "hevc" && f.available);
}

export async function decodeCheck(
  path: string, signal: AbortSignal | undefined, expected: Expected,
): Promise<QualityReport> {
  try {
    const info = await probe(path, signal);
    const timing = new DecodeTiming(info, expected);
    await run(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", ...mediaInput,
      "-i", path, "-map", "0", "-fps_mode", "passthrough", ...timingOptions, "-f", "null", "-",
    ], { signal, timeout: renderTimeout, onOutput: chunk => timing.accept(chunk) });
    const report = timing.finish();
    if (report.audio) report.loudness = await measureProgram(path, signal);
    return report;
  } catch {
    if (signal?.aborted) editorFailure("CANCELLED", "解码复查已取消");
    editorFailure("QA_FAILED", "独立全流解码或音画校验未通过");
  }
}

async function checkFrame(path: string, frame: number, depth: 8 | 16, width: number, height: number,
  signal: AbortSignal): Promise<QualityReport> {
  let log = "";
  try {
    await run(binaries.ffmpeg, [
      "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-xerror", "-err_detect", "explode",
      ...mediaInput, "-f", "png_pipe", "-i", path, "-map", "0", "-vf", "showinfo", "-f", "null", "-",
    ], { signal, onErrorOutput: chunk => { if (log.length < 65536) log += chunk; } });
  } catch (error) {
    if (signal.aborted) throw error;
    editorFailure("QA_FAILED", "独立 PNG 解码复查失败");
  }
  const frames = [...log.matchAll(/Parsed_showinfo[^\n]*\bn:\s*(\d+)\s+pts:.*?\bfmt:(\w+).*?\bs:(\d+)x(\d+)/g)];
  const formats = depth === 16 ? ["rgb48be", "rgba64be"] : ["rgb24", "rgba"];
  if (frames.length !== 1 || frames[0][1] !== "0" || !formats.includes(frames[0][2]) ||
      Number(frames[0][3]) !== width || Number(frames[0][4]) !== height)
    editorFailure("QA_FAILED", "PNG 帧数、尺寸或位深与审批不一致");
  return { width, height, decodedFrames: 1, video: true, audio: false, streams: 1,
    duration: 0, still: { frame, depth }, checkedAt: Date.now() };
}

export class Delivery {
  constructor(private readonly film: FilmCraft, private readonly cas: ContentAddressedStore) {}

  async execute(job: Job, revision: Revision, signal: AbortSignal, step: (value: string) => void): Promise<JobResult> {
    const input = job.input;
    if (input.kind === "worker") editorFailure("INVALID_ARGUMENT", "请交给模型执行");
    if ((input.kind === "export" || input.kind === "document") && !job.approval?.granted)
      editorFailure("PERMISSION_DENIED", "需要批准导出");
    return guardMemory(renderMemory(revision, input), signal, child => input.kind === "document"
      ? deliverDocument(this.film, this.cas, job.project, revision, input.command, child, step)
      : this.render(job.project, input, revision, child, step));
  }

  // Full-resolution internal intermediate only. No published job, path or download grant.
  async mergeInput(project: string, revision: Revision, signal = new AbortController().signal) {
    const input = { kind: "export", options: { format: "prores", burnCaptions: true } } as const;
    const result = await guardMemory(renderMemory(revision, input), signal, child =>
      this.render(project, input, revision, child, () => {}));
    return result.blob;
  }

  private async render(project: string, input: Exclude<Job["input"], { kind: "worker" | "document" }>, revision: Revision,
    signal: AbortSignal, step: (value: string) => void): Promise<JobResult> {
    const tmp = await this.film.staging.create("render");
    try {
      if (input.kind === "proxy") {
        const asset = revision.assets.find(a => a.id === input.asset);
        if (!asset || !await verifyMedia(this.cas, asset)) editorFailure("ASSET_NOT_FOUND", "代理源素材丢失或损坏");
        const still = isStill(asset);
        const { video, audio, width, height } = asset.info;
        step(still ? "压缩代理图片" : video ? "压缩代理视频" : "压缩代理音频");
        const path = join(tmp, still ? "proxy.jpg" : video ? "proxy.mp4" : "proxy.m4a");
        const [w, h] = width < height ? [540, 960] : [960, 540];
        const scale = `scale=w='min(${w},iw)':h='min(${h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
        // Quantizing timestamps to the nominal frame rate shifts variable-duration holds.
        await run(binaries.ffmpeg, [
          "-nostdin", "-v", "error", "-xerror", ...mediaInput, "-i", this.cas.pathFor(asset.editSource ?? asset.source), "-map_metadata", "-1", "-map_chapters", "-1",
          ...(video ? ["-map", "0:V:0", "-vf", scale] : []),
          ...(audio ? ["-map", "0:a:0", "-c:a", "aac", "-b:a", "128k"] : []),
          ...(still ? ["-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-threads", "1", "-f", "image2", "-update", "1"]
            : video ? ["-c:v", "libx264", "-crf", "24", "-threads", "2", "-pix_fmt", "yuv420p",
              "-fps_mode:v", "passthrough", "-enc_time_base:v", "filter"] : []),
          ...(still ? [] : ["-movflags", "+faststart"]), path,
        ], { signal, timeout: renderTimeout });
        return { blob: await this.cas.importFile(path, mediaType(path)) };
      }
      const preview = input.kind === "preview";
      const options: ExportOptions = preview ? { format: "h264", range: input.range } : input.options;
      const { frames, fps, width, height } = revision.timeline;
      if (options.format === "png") {
        const { frame, depth } = options;
        if (frame === undefined || !depth) editorFailure("INVALID_ARGUMENT", "单帧导出缺少帧号或位深");
        step("FilmCraft 渲染第 " + frame + " 帧");
        const path = await this.film.captureFrame(project, revision, tmp, frame, depth, signal);
        step("FFmpeg 复查单帧尺寸和位深");
        const qa = await checkFrame(path, frame, depth, width, height, signal);
        return { blob: await this.cas.importFile(path, "image/png"), qa };
      }
      const { start, end } = options.range ?? { start: 0, end: frames };
      const name = "program" + extensions[options.format];
      const path = join(tmp, name);
      // FilmCraft only offers HEVC on some hardware. Render a high precision
      // master once on other hosts, then encode it with the bundled x265.
      const software = options.format === "hevc" && await encodeHevcInSoftware(tmp, signal);
      const params = {
        wait: true, burnCaptions: preview || !!options.burnCaptions, captionSidecar: options.captionSidecar,
        ...(software ? { path: join(tmp, "master.mov"), format: "prores", proresProfile: "4444xq", audioCodec: "pcm" }
          : { path, format: options.format }),
        ...(options.range ? { range: "custom", startSeconds: seconds(start, fps), endSeconds: seconds(end, fps) } : {}),
        ...(preview ? { scale: Math.min(1, 960 / width, 540 / height), quality: 70, hardwareEncoding: "off" }
          : { quality: options.quality, loudnessLufs: options.loudnessLufs }),
      };
      step(preview ? "渲染时间线预览" : "FilmCraft 编码");
      const result = await runFilmCraft([
        "--compact", "--project", await this.film.verified(project, revision), "--data-dir", tmp,
        "exec", "file.exportMedia", JSON.stringify(params),
      ], { cwd: tmp, inputs: [this.film.mediaRoot(project)], signal, timeout: renderTimeout });
      const status = z.object({ offlineMedia: z.array(z.unknown()), result: z.object({ bytes: z.number().positive() }) })
        .parse(JSON.parse(result.toString()));
      if (status.offlineMedia.length) editorFailure("QA_FAILED", "存在离线媒体，已阻止交付");
      if (software) {
        step("FFmpeg 软件编码 HEVC");
        const crf = Math.round(40 - (options.quality ?? 85) * 0.24);
        await run(binaries.ffmpeg, [
          "-nostdin", "-v", "error", "-xerror", ...mediaInput, "-i", params.path,
          "-map", "0:v:0", "-map", "0:a?", "-map_metadata", "-1", "-fps_mode", "passthrough",
          "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-crf", String(crf),
          "-x265-params", "pools=4:frame-threads=2:log-level=error", "-c:a", "aac", "-b:a", "256k",
          "-movflags", "+faststart", path,
        ], { signal, timeout: renderTimeout });
      }
      step("FFmpeg 独立全流解码");
      const audioOnly = audioExport(options.format);
      const qa = await decodeCheck(path, signal, {
        frames: audioOnly ? 0 : end - start, duration: seconds(end - start, fps),
        format: options.format, ...(preview || audioOnly ? {} : { width, height }),
        audio: audioOnly || revision.timeline.tracks.some(t => t.kind === "audio" && t.clips.length > 0),
      });
      if (qa.loudness && options.loudnessLufs !== undefined) qa.loudness.targetLufs = options.loudnessLufs;
      const sidecar = options.captionSidecar
        ? await validateSidecar(this.cas, params.path, options.captionSidecar, seconds(end - start, fps), signal)
        : undefined;
      return { blob: await this.cas.importFile(path, mediaType(name)), qa, sidecar };
    } finally {
      await this.film.staging.release(tmp);
    }
  }
}
