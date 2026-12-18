/**
 * Controlled execution of a render plan.
 *
 * The plan is data. This module is the only place that turns it into process
 * arguments, and it builds them from enumerations and numbers alone: a caller
 * cannot supply a filter string, a path or an input. Every path comes from a
 * directory the daemon allocated, every input is a content-addressed object,
 * and the input protocol list is fixed.
 *
 * Frame selection is done by the plan, not by a decoder seeking. Each asset is
 * decoded once into raw frames, and the frames the plan names are picked out by
 * ordinal and written into a constant-rate working stream. That is the same
 * method `scripts/check_sampling_map.py` already verifies against variable
 * frame rate sources with a non-zero start, and it is what makes a proxy and a
 * master agree about where every cut is.
 *
 * A render that is cancelled or fails publishes nothing and releases its
 * staging directory. The directory is only kept alive when the caller asks for
 * it, because the output lives there.
 */
import { join } from "node:path";
import { open, stat } from "node:fs/promises";
import type { RenderPlan, EncodingProfile, FrameSource } from "@ave/ave-engine";
import { editorFailure } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { binaries, run } from "../process.js";
import { mediaInput } from "../media.js";
import { guardMemory } from "../resource-budget.js";
import type { Staging } from "../staging.js";

/** Bounds a render may not exceed. */
export const RENDER_LIMITS = {
  maxFrames: 2_000_000,
  maxDurationMs: 24 * 3600_000,
  threads: 2,
  maxOutputBytes: 8 * 1024 * 1024 * 1024,
  /** A decoded working stream must fit in memory for one frame at a time. */
  maxFrameBytes: 512 * 1024 * 1024,
} as const;

export interface ExecuteOptions {
  readonly plan: RenderPlan;
  readonly cas: ContentAddressedStore;
  readonly staging: Staging;
  /** Source file per asset id, already resolved to store objects. */
  readonly sources: ReadonlyMap<string, string>;
  /** Decoded frame geometry per asset id, from the recorded asset. */
  readonly geometry: ReadonlyMap<string, { width: number; height: number }>;
  readonly signal: AbortSignal;
  /** Extra memory the render is expected to need, in bytes. */
  readonly memoryEstimate?: number;
}

export interface ExecuteResult {
  /** Path of the produced file. The caller owns it and must release it. */
  readonly file: string;
  readonly bytes: number;
  /** The plan digest this output belongs to. */
  readonly digest: string;
}

/**
 * Fixed input hardening for a source file. A caller never contributes to this
 * list, and the protocol and format whitelists keep a source from being
 * anything but a local media file.
 */
const INPUT_GUARD = [
  "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode",
  ...mediaInput,
] as const;

/**
 * Guard for a working stream this process produced itself.
 *
 * The source whitelist deliberately excludes raw video, because a source file
 * must be a real container. A working stream is bytes this module just wrote,
 * so it is opened with an exact format and geometry instead of a whitelist,
 * and still without any protocol that could reach the network.
 */
const WORKING_GUARD = [
  "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode",
  "-protocol_whitelist", "file,pipe",
] as const;

/** Scale to the plan's output size, preserving aspect by padding. */
function scaleFilter(width: number, height: number): string {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 16 || height < 16 || width > 16384 || height > 16384) {
    editorFailure("INVALID_ARGUMENT", "输出尺寸超出允许范围");
  }
  // Only numbers validated here reach the string. Nothing a caller wrote is in it.
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
}

/** Encoder arguments for an encoding profile. Every value is validated here. */
function encodingArgs(encoding: EncodingProfile): string[] {
  if (encoding.kind === "png") {
    if (encoding.depth !== 8 && encoding.depth !== 16) {
      editorFailure("INVALID_ARGUMENT", "PNG 位深只能是 8 或 16");
    }
    return ["-c:v", "png", "-pix_fmt", encoding.depth === 16 ? "rgb48be" : "rgb24"];
  }
  if (encoding.kind === "pcm") {
    if (!Number.isInteger(encoding.rate) || encoding.rate < 8000 || encoding.rate > 192000) {
      editorFailure("INVALID_ARGUMENT", "音频采样率超出允许范围");
    }
    return ["-c:a", "pcm_s16le", "-ar", String(encoding.rate)];
  }
  if (encoding.kind === "lossless") {
    // FFV1 keeps every pixel, so a render can be compared against the plan.
    return ["-c:v", "ffv1", "-pix_fmt", "bgr0"];
  }
  if (!Number.isInteger(encoding.quality) || encoding.quality < 0 || encoding.quality > 100) {
    editorFailure("INVALID_ARGUMENT", "编码质量超出 0 到 100");
  }
  // Quality maps to a bounded CRF, so a caller cannot pick an arbitrary rate.
  const crf = Math.round(51 - (encoding.quality / 100) * 41);
  const args = ["-c:v", "libx264", "-preset", "medium", "-crf", String(crf), "-pix_fmt", "yuv420p"];
  if (encoding.audio === "aac") args.push("-c:a", "aac", "-b:a", "192k");
  else args.push("-an");
  return args;
}

/** The extension follows the encoding, never the caller. */
function outputName(encoding: EncodingProfile): string {
  if (encoding.kind === "png") return "frame.png";
  if (encoding.kind === "pcm") return "audio.wav";
  if (encoding.kind === "lossless") return "reference.mkv";
  return "program.mp4";
}

/** The frame rate of the working stream, as an exact `num/den` string. */
function workingRate(renderPlan: RenderPlan): string {
  const { profile } = renderPlan;
  if (profile.kind === "frame") return "1/1";
  const [num, den] = profile.fps;
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    editorFailure("INVALID_ARGUMENT", "输出帧率无效");
  }
  return `${num}/${den}`;
}

/**
 * Decode an asset into raw frames.
 *
 * Decoding is streamed into a file rather than held in memory, so a long
 * source does not have to fit. Frames keep their presentation order, which is
 * the order the plan's `sourceFrame` refers to.
 */
async function decodeRaw(
  file: string,
  geometry: { width: number; height: number },
  target: string,
  signal: AbortSignal,
): Promise<number> {
  const bytesPerFrame = geometry.width * geometry.height * 3;
  if (bytesPerFrame > RENDER_LIMITS.maxFrameBytes) {
    editorFailure("RESOURCE_EXHAUSTED", "单帧解码尺寸超过上限");
  }
  await run(binaries.ffmpeg, [
    ...INPUT_GUARD,
    "-threads", String(RENDER_LIMITS.threads),
    "-i", file,
    "-map", "0:v:0",
    "-fps_mode", "passthrough",
    "-pix_fmt", "rgb24",
    "-f", "rawvideo",
    "-y", target,
  ], { signal, timeout: RENDER_LIMITS.maxDurationMs });
  const info = await stat(target);
  if (!info.isFile() || info.size % bytesPerFrame !== 0) {
    editorFailure("QA_FAILED", "解码结果不是整数个完整帧");
  }
  return info.size / bytesPerFrame;
}

/**
 * Write the frames the plan names into a constant-rate working stream.
 *
 * Frames are picked by ordinal from the decoded source, so a variable frame
 * rate source and a constant one are handled the same way and the cut points
 * land exactly where the plan says.
 */
async function assembleWorking(
  renderPlan: RenderPlan,
  decoded: ReadonlyMap<string, { file: string; frames: number; bytesPerFrame: number }>,
  target: string,
  signal: AbortSignal,
): Promise<void> {
  const handle = await open(target, "wx", 0o600);
  try {
    const readers = new Map<string, Awaited<ReturnType<typeof open>>>();
    for (const [assetId, entry] of decoded) {
      readers.set(assetId, await open(entry.file, "r"));
    }
    try {
      for (const entry of renderPlan.frameSources as readonly FrameSource[]) {
        if (signal.aborted) editorFailure("CANCELLED", "渲染已取消");
        const source = decoded.get(entry.assetId)!;
        const reader = readers.get(entry.assetId)!;
        if (entry.sourceFrame < 0 || entry.sourceFrame >= source.frames) {
          editorFailure("INVALID_ARGUMENT", `计划引用的源帧 ${entry.sourceFrame} 超出素材 ${entry.assetId} 的解码范围`);
        }
        const buffer = Buffer.alloc(source.bytesPerFrame);
        const { bytesRead } = await reader.read(
          buffer, 0, source.bytesPerFrame, entry.sourceFrame * source.bytesPerFrame,
        );
        if (bytesRead !== source.bytesPerFrame) {
          editorFailure("QA_FAILED", `源帧 ${entry.sourceFrame} 读取不完整`);
        }
        await handle.write(buffer);
      }
    } finally {
      for (const reader of readers.values()) await reader.close();
    }
  } finally {
    await handle.close();
  }
}

/**
 * Render a plan.
 *
 * The staging directory is released on every failure and on cancellation. On
 * success the caller owns the produced file and must release the directory it
 * lives in, which is why the directory is returned alongside it.
 */
export async function executePlan(options: ExecuteOptions): Promise<ExecuteResult & { directory: string }> {
  const { plan: renderPlan, staging, sources, geometry, signal } = options;
  const frames = renderPlan.frames[1] - renderPlan.frames[0];
  if (frames <= 0 || frames > RENDER_LIMITS.maxFrames) {
    editorFailure("INVALID_ARGUMENT", `渲染帧数 ${frames} 超出允许范围`);
  }
  if (renderPlan.frameSources.length !== frames) {
    editorFailure("INVALID_ARGUMENT", "计划帧数与取帧表不一致");
  }

  const assetIds = [...new Set(renderPlan.frameSources.map(entry => entry.assetId))].sort();
  for (const assetId of assetIds) {
    const file = sources.get(assetId);
    if (!file) editorFailure("ASSET_NOT_FOUND", `素材 ${assetId} 没有解析到源文件`);
    // The input must be a store object, never anything a caller supplied.
    if (!file.includes("/objects/")) {
      editorFailure("PERMISSION_DENIED", "渲染输入必须来自内容库");
    }
    if (!geometry.has(assetId)) {
      editorFailure("ASSET_NOT_FOUND", `素材 ${assetId} 没有登记解码尺寸`);
    }
  }

  const directory = await staging.create("render");
  try {
    const decoded = new Map<string, { file: string; frames: number; bytesPerFrame: number }>();
    for (const assetId of assetIds) {
      const size = geometry.get(assetId)!;
      const target = join(directory, `decoded-${assetId}.rgb`);
      const count = await decodeRaw(sources.get(assetId)!, size, target, signal);
      decoded.set(assetId, { file: target, frames: count, bytesPerFrame: size.width * size.height * 3 });
    }

    const working = join(directory, "working.rgb");
    await assembleWorking(renderPlan, decoded, working, signal);

    const { profile } = renderPlan;
    const size = { width: profile.width, height: profile.height };
    const output = join(directory, outputName(renderPlan.encoding));
    const args = [
      ...WORKING_GUARD,
      "-threads", String(RENDER_LIMITS.threads),
      "-f", "rawvideo", "-pix_fmt", "rgb24",
      "-s", `${size.width}x${size.height}`,
      "-framerate", workingRate(renderPlan),
      "-i", working,
      "-vf", scaleFilter(size.width, size.height),
      ...encodingArgs(renderPlan.encoding),
      "-y", output,
    ];
    // The container follows the encoding, so a lossless reference is written
    // into a format that keeps it lossless.
    if (renderPlan.encoding.kind === "lossless") args.splice(args.length - 2, 0, "-f", "matroska");

    const estimate = options.memoryEstimate ?? 256 * 1024 * 1024;
    let diagnostics = "";
    await guardMemory(estimate, signal, child => run(binaries.ffmpeg, args, {
      signal: child,
      timeout: RENDER_LIMITS.maxDurationMs,
      limit: RENDER_LIMITS.maxOutputBytes,
      onErrorOutput(text) { diagnostics = (diagnostics + text).slice(-4096); },
    }).catch(error => {
      // Keep the engine's own words: a generic failure hides the real cause.
      throw new Error(`${(error as Error).message}\n${diagnostics.trim()}`);
    }));

    const info = await stat(output);
    if (!info.isFile() || info.size === 0) {
      editorFailure("QA_FAILED", "渲染没有产出文件");
    }
    if (info.size > RENDER_LIMITS.maxOutputBytes) {
      editorFailure("RESOURCE_EXHAUSTED", "渲染产物超过大小上限");
    }
    // The caller owns the directory now; it must release it after consuming
    // the output. Nothing is released here on the success path.
    return { file: output, bytes: info.size, digest: renderPlan.digest, directory };
  } catch (error) {
    // Cancellation and failure release the directory and publish nothing.
    await staging.release(directory);
    throw error;
  }
}
