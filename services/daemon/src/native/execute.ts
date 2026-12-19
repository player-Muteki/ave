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
import { dirname, join } from "node:path";
import { open, stat, unlink, writeFile } from "node:fs/promises";
import type { RenderPlan, EncodingProfile, FrameSource } from "@ave/ave-engine";
import { editorFailure } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { runIsolated } from "./isolated.js";
import { mediaInput } from "../media.js";
import { guardMemory } from "../resource-budget.js";
import type { Staging } from "./staging.js";

/** How many output samples are read and written at a time, so memory stays bounded. */
const AUDIO_BLOCK = 1 << 16;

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
  /** Audio sample rate per asset id, for the assets that have sound. */
  readonly assetRates?: ReadonlyMap<string, number>;
  /** The sequence's audio sample rate. */
  readonly sampleRate?: number;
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

/** Parse a canonical exact ratio string like "1/2" or "3" into a finite number. */
export function parseRatio(value: string | undefined, fallback = 1): number {
  if (!value) return fallback;
  const parts = value.split("/");
  if (parts.length === 1) {
    const n = Number(parts[0]);
    return Number.isFinite(n) ? n : fallback;
  }
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) return num / den;
  }
  return fallback;
}

function formatSrtTime(seconds: number): string {
  const msTotal = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(msTotal / 3_600_000);
  const minutes = Math.floor((msTotal % 3_600_000) / 60_000);
  const secs = Math.floor((msTotal % 60_000) / 1000);
  const ms = msTotal % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/** Format captions from a render plan into an SRT subtitle document relative to the rendered window. */
export function buildCaptionsSrt(renderPlan: RenderPlan): string {
  const fps = renderPlan.profile.kind === "frame" ? ([1, 1] as const) : renderPlan.profile.fps;
  const [winStart, winEnd] = renderPlan.frames;
  const blocks: string[] = [];
  let index = 1;
  for (const cue of renderPlan.captions) {
    const startFrame = Math.max(cue.frames[0], winStart) - winStart;
    const endFrame = Math.min(cue.frames[1], winEnd) - winStart;
    if (endFrame <= startFrame) continue;
    const startSec = (startFrame * fps[1]) / fps[0];
    const endSec = (endFrame * fps[1]) / fps[0];
    blocks.push(`${index}\n${formatSrtTime(startSec)} --> ${formatSrtTime(endSec)}\n${cue.text}\n`);
    index += 1;
  }
  return blocks.join("\n");
}

function escapeFilterPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

export interface CompositeGraph {
  readonly extraInputArgs: readonly string[];
  readonly extraInputFiles: readonly string[];
  readonly filterArgs: readonly string[];
  readonly videoMap?: string;
}

/**
 * Build deterministic FFmpeg filter arguments for graphic layers and captions.
 *
 * When a plan has neither asset-backed graphic layers nor captions, this emits
 * the exact single `-vf scale=...` chain used by plain video renders.
 */
export function buildCompositeGraph(
  renderPlan: RenderPlan,
  sources: ReadonlyMap<string, string>,
  baseInputCount: number,
  captionsFile?: string,
): CompositeGraph {
  const { width, height } = renderPlan.profile;
  const baseScale = scaleFilter(width, height);
  const graphicLayers = renderPlan.layers.filter(
    (layer): layer is typeof layer & { source: { readonly assetId: string; readonly sourceBounds?: readonly [number, number, number, number] } } =>
      layer.kind === "graphic" && Boolean(layer.source?.assetId),
  );
  if (graphicLayers.length === 0 && !captionsFile) {
    return {
      extraInputArgs: [],
      extraInputFiles: [],
      filterArgs: ["-vf", baseScale],
    };
  }

  const extraInputArgs: string[] = [];
  const extraInputFiles: string[] = [];
  const chains: string[] = [`[0:v]${baseScale}[v0]`];
  let currentLabel = "v0";
  let inputIdx = baseInputCount;
  const [winStart] = renderPlan.frames;

  for (let i = 0; i < graphicLayers.length; i++) {
    const layer = graphicLayers[i]!;
    const file = sources.get(layer.source.assetId);
    if (!file) {
      editorFailure("ASSET_NOT_FOUND", `图层 ${layer.id} 引用的素材 ${layer.source.assetId} 没有解析到源文件`);
    }
    if (!file.includes("/objects/")) {
      editorFailure("PERMISSION_DENIED", "图层输入必须来自内容库");
    }
    extraInputArgs.push("-i", file);
    extraInputFiles.push(file);

    const opacity = Math.max(0, Math.min(1, parseRatio(layer.opacity, 1)));
    const layerLabel = `gl${i}`;
    if (opacity < 1) {
      chains.push(`[${inputIdx}:v]format=rgba,colorchannelmixer=aa=${opacity.toFixed(6)}[${layerLabel}]`);
    } else {
      chains.push(`[${inputIdx}:v]format=rgba[${layerLabel}]`);
    }

    const bounds = layer.source.sourceBounds;
    const x = bounds ? Math.trunc(bounds[0]) : 0;
    const y = bounds ? Math.trunc(bounds[1]) : 0;
    const enableParts: string[] = [];
    if (layer.frames) {
      const startN = Math.max(0, layer.frames[0] - winStart);
      const endN = Math.max(startN, layer.frames[1] - winStart - 1);
      enableParts.push(`:enable='between(n,${startN},${endN})'`);
    }
    const nextLabel = `v${i + 1}`;
    chains.push(`[${currentLabel}][${layerLabel}]overlay=x=${x}:y=${y}${enableParts.join("")}[${nextLabel}]`);
    currentLabel = nextLabel;
    inputIdx += 1;
  }

  if (captionsFile) {
    extraInputFiles.push(captionsFile);
    const nextLabel = "vcap";
    chains.push(`[${currentLabel}]subtitles='${escapeFilterPath(captionsFile)}'[${nextLabel}]`);
    currentLabel = nextLabel;
  }

  return {
    extraInputArgs,
    extraInputFiles,
    filterArgs: ["-filter_complex", chains.join(";")],
    videoMap: `[${currentLabel}]`,
  };
}

/** Encoder arguments for an encoding profile. Every value is validated here. */
function encodingArgs(encoding: EncodingProfile): string[] {
  if (encoding.kind === "png") {
    if (encoding.depth !== 8 && encoding.depth !== 16) {
      editorFailure("INVALID_ARGUMENT", "PNG 位深只能是 8 或 16");
    }
    return ["-c:v", "png", "-pix_fmt", encoding.depth === 16 ? "rgb48be" : "rgb24"];
  }
  if (encoding.kind === "pcm" || encoding.kind === "wav" || encoding.kind === "flac") {
    if (!Number.isInteger(encoding.rate) || encoding.rate < 8000 || encoding.rate > 192000) {
      editorFailure("INVALID_ARGUMENT", "音频采样率超出允许范围");
    }
    const codec = encoding.kind === "flac" ? "flac" : "pcm_s16le";
    return ["-c:a", codec, "-ar", String(encoding.rate)];
  }
  if (encoding.kind === "lossless") {
    // FFV1 keeps every pixel, so a render can be compared against the plan.
    return ["-c:v", "ffv1", "-pix_fmt", "bgr0"];
  }
  if (encoding.kind === "prores") {
    // The profile index is fixed by the named profile, so a caller cannot
    // reach an encoder configuration nobody verified.
    const profiles = { proxy: 0, lt: 1, standard: 2, hq: 3 } as const;
    const index = profiles[encoding.profile];
    if (index === undefined) editorFailure("INVALID_ARGUMENT", "未知的 ProRes 档位");
    const args = [
      "-c:v", "prores_ks", "-profile:v", String(index),
      "-pix_fmt", "yuv422p10le", "-vendor", "apl0",
    ];
    if (encoding.audio === "pcm") args.push("-c:a", "pcm_s16le");
    else args.push("-an");
    return args;
  }
  if (!Number.isInteger(encoding.quality) || encoding.quality < 0 || encoding.quality > 100) {
    editorFailure("INVALID_ARGUMENT", "编码质量超出 0 到 100");
  }
  // Quality maps to a bounded CRF, so a caller cannot pick an arbitrary rate.
  const crf = Math.round(51 - (encoding.quality / 100) * 41);
  const encoder = encoding.kind === "hevc" ? "libx265" : "libx264";
  const args = ["-c:v", encoder, "-preset", "medium", "-crf", String(crf), "-pix_fmt", "yuv420p"];
  if (encoding.audio === "aac") args.push("-c:a", "aac", "-b:a", "192k");
  else args.push("-an");
  return args;
}

/** The container an encoding belongs in, or undefined to let FFmpeg choose. */
function containerOf(encoding: EncodingProfile): string | undefined {
  if (encoding.kind === "lossless") return "matroska";
  if (encoding.kind === "prores") return "mov";
  if (encoding.kind === "wav" || encoding.kind === "pcm") return "wav";
  if (encoding.kind === "flac") return "flac";
  return undefined;
}

/** The extension follows the encoding, never the caller. */
function outputName(encoding: EncodingProfile): string {
  if (encoding.kind === "png") return "frame.png";
  if (encoding.kind === "pcm" || encoding.kind === "wav") return "audio.wav";
  if (encoding.kind === "flac") return "audio.flac";
  if (encoding.kind === "prores") return "program.mov";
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
  range?: { readonly min: number; readonly max: number },
): Promise<number> {
  const bytesPerFrame = geometry.width * geometry.height * 3;
  if (bytesPerFrame > RENDER_LIMITS.maxFrameBytes) {
    editorFailure("RESOURCE_EXHAUSTED", "单帧解码尺寸超过上限");
  }
  const spanArgs = range
    ? [
        "-vf", `trim=start_frame=${range.min}:end_frame=${range.max + 1},setpts=PTS-STARTPTS`,
        "-frames:v", String(range.max - range.min + 1),
      ]
    : [];
  // The decoder may read this one source and write into the staging directory.
  await runIsolated({
    program: "ffmpeg",
    stage: dirname(target),
    inputs: [file],
    args: [
      ...INPUT_GUARD,
      "-threads", String(RENDER_LIMITS.threads),
      "-i", file,
      "-map", "0:v:0",
      "-fps_mode", "passthrough",
      ...spanArgs,
      "-pix_fmt", "rgb24",
      "-f", "rawvideo",
      "-y", target,
    ],
    signal,
    timeout: RENDER_LIMITS.maxDurationMs,
  });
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
/**
 * Round a value to the nearest single-precision float.
 *
 * The mix is computed in single precision because that is what the engine the
 * migration is measured against computes in, and a different precision would
 * change the last digit of a sample. `Math.fround` is exactly that rounding.
 */
const f32 = Math.fround;

/**
 * How a source's channels land on the two channels the program carries.
 *
 * The program is stereo, as the legacy engine's output is for every format it
 * exports. Each row is what one output channel receives from each source
 * channel. Measured against the engine, with one source channel driven at a
 * constant level:
 *
 * - mono: both sides carry the source;
 * - stereo: each side carries its own channel, and the other stays silent;
 * - 5.1: L and R carry their own channel, C goes to both sides and Ls and Rs
 *   to their own side at 1/sqrt(2), and LFE is dropped. That is ITU-R BS.775,
 *   which is the matrix the engine's own channel conversion uses;
 * - any other count: the engine takes the first two channels, and that is not
 *   reproduced here. A count nothing verified is refused rather than guessed,
 *   because guessing would change the sound.
 */
function foldToStereo(channels: number): readonly (readonly number[])[] {
  const K = f32(1 / Math.SQRT2);
  switch (channels) {
    case 1:
      return [[1], [1]];
    case 2:
      return [[1, 0], [0, 1]];
    case 6:
      return [[1, 0, K, 0, K, 0], [0, 1, K, 0, 0, K]];
    default:
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        `素材有 ${channels} 个声道；原生混音只按单声道、立体声与 5.1 折叠，${channels} 声道没有已验证的折叠方式`,
      );
  }
}

/**
 * Turn a mixed position back into a 16-bit sample.
 *
 * The conversion is the engine's own, measured at thirty levels: a position is
 * normalised by 32768, and the written sample is the position scaled by 32767
 * and rounded. A position beyond the range a 16-bit sample can hold is clamped
 * rather than wrapped, which is what the engine does when two loud sources
 * add up.
 */
function toSample(position: number): number {
  const clamped = position > 1 ? 1 : position < -1 ? -1 : position;
  return Math.round(clamped * 32767);
}

/**
 * Build the audio working stream the plan describes.
 *
 * Each operation names a source sample interval and the output interval it
 * lands on, so the mix is assembled by placing source samples at their output
 * positions rather than by trusting a decoder's own timeline. Silence fills
 * any position no operation covers, so a gap stays a gap.
 *
 * Two clips that cover the same output samples are summed, because that is what
 * two tracks are: measured against the legacy engine, a constant 3000 on one
 * track and 5000 on another produced 8000, and two sources of 20000 produced
 * 32767. The sum is taken first and clamped once at the end, which is what
 * makes 20000 + 20000 - 20000 come out as 20000 rather than 12767.
 */
async function assembleAudio(
  renderPlan: RenderPlan,
  sources: ReadonlyMap<string, string>,
  assetRates: ReadonlyMap<string, number>,
  sampleRate: number,
  target: string,
  signal: AbortSignal,
): Promise<void> {
  if (!renderPlan.audio.length) return;
  const [startText, endText] = renderPlan.sampleRange;
  const total = Number(endText) - Number(startText);
  if (total <= 0) return;

  // One decoded stream per asset, so a clip that appears twice is read once.
  // The plan states how many channels each asset has, so the decoder is asked
  // for exactly that and the fold below is decided by the project, not by
  // whatever a decoder reported.
  const decoded = new Map<string, { file: string; channels: number }>();
  const directory = dirname(target);
  for (const op of renderPlan.audio) {
    if (decoded.has(op.assetId)) continue;
    const rate = assetRates.get(op.assetId);
    if (!rate) editorFailure("INVALID_ARGUMENT", `素材 ${op.assetId} 没有登记音频采样率`);
    const channels = op.sourceChannels;
    if (!Number.isInteger(channels) || channels < 1) {
      editorFailure("INVALID_ARGUMENT", `素材 ${op.assetId} 的声道数 ${String(channels)} 无效`);
    }
    const file = join(directory, `audio-${op.assetId}.s16`);
    await runIsolated({
      program: "ffmpeg",
      stage: directory,
      inputs: [sources.get(op.assetId)!],
      args: [
        ...INPUT_GUARD,
        "-threads", String(RENDER_LIMITS.threads),
        "-i", sources.get(op.assetId)!,
        "-map", "0:a:0",
        "-f", "s16le", "-ac", String(channels), "-ar", String(rate),
        "-y", file,
      ],
      signal,
      timeout: RENDER_LIMITS.maxDurationMs,
    });
    decoded.set(op.assetId, { file, channels });
  }

  // Two interleaved channels of single-precision positions, accumulated so a
  // later clip adds to what is already there.
  const output = new Float32Array(total * 2);
  const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
  try {
    for (const [assetId, entry] of decoded) handles.set(assetId, await open(entry.file, "r"));
    for (const op of renderPlan.audio) {
      if (signal.aborted) editorFailure("CANCELLED", "渲染已取消");
      const entry = decoded.get(op.assetId)!;
      const channels = entry.channels;
      const fold = foldToStereo(channels);
      const [fromText, toText] = op.sourceSamples;
      const [outFromText, outToText] = op.outputSamples;
      const from = Number(fromText);
      const to = Number(toText);
      const outFrom = Number(outFromText) - Number(startText);
      const outTo = Number(outToText) - Number(startText);
      const sourceAvailable = to - from;
      const outputLength = outTo - outFrom;
      if (sourceAvailable <= 0 || outputLength <= 0) continue;
      const handle = handles.get(op.assetId)!;
      const sourceRate = assetRates.get(op.assetId)!;
      // A clip that lands partly outside the rendered range is clipped rather
      // than allowed to write past the end of the output.
      const writable = Math.min(outputLength, total - outFrom);
      if (writable <= 0) continue;
      const clipGain = f32(parseRatio(op.gain, 1));
      // Which source channels reach which output channel, and which of them
      // this operation actually reads. Reading only the channels a row names
      // keeps a silent channel out of the sum entirely.
      const rows = fold.map(row => row.map((gain, channel) => ({ gain: f32(f32(gain) * clipGain), channel })).filter(item => item.gain));
      const frameBytes = channels * 2;
      // The source is read in blocks, so one long clip does not have to fit in
      // memory. Each block covers a run of output samples and the source
      // samples that run needs, plus one more for the interpolation.
      for (let start = 0; start < writable; start += AUDIO_BLOCK) {
        if (signal.aborted) editorFailure("CANCELLED", "渲染已取消");
        const count = Math.min(AUDIO_BLOCK, writable - start);
        // The operation's source interval is in the source's own samples, so
        // the number of source samples to read follows the source rate.
        const first = Math.min(Math.floor((start * sourceRate) / sampleRate), sourceAvailable - 1);
        const last = Math.min(
          Math.floor(((start + count - 1) * sourceRate) / sampleRate) + 1,
          sourceAvailable - 1,
        );
        const sourceLength = last - first + 1;
        const chunk = Buffer.alloc(sourceLength * frameBytes);
        const { bytesRead } = await handle.read(chunk, 0, sourceLength * frameBytes, (from + first) * frameBytes);
        if (bytesRead !== sourceLength * frameBytes) {
          editorFailure("QA_FAILED", `音频区间 [${from},${to}) 读取不完整`);
        }
        for (let i = 0; i < count; i++) {
          // Resampling is linear between neighbouring source samples. The
          // output position is derived from the absolute output sample, so two
          // adjacent clips that meet at a sample still meet at exactly one
          // sample.
          const position = sourceRate === sampleRate ? i + start : ((i + start) * sourceRate) / sampleRate;
          const lower = Math.min(Math.floor(position) - first, sourceLength - 1);
          const upper = sourceRate === sampleRate ? lower : Math.min(sourceLength - 1, lower + 1);
          const fraction = sourceRate === sampleRate ? 0 : position - Math.floor(position);
          const base = (outFrom + start + i) * 2;
          for (let side = 0; side < 2; side++) {
            let sum = output[base + side]!;
            for (const { gain, channel } of rows[side]!) {
              const a = chunk.readInt16LE((lower * channels + channel) * 2);
              const b = chunk.readInt16LE((upper * channels + channel) * 2);
              const sample = fraction === 0 ? a : a + (b - a) * fraction;
              sum = f32(sum + f32(f32(sample / 32768) * f32(gain)));
            }
            output[base + side] = sum;
          }
        }
      }
    }
  } finally {
    for (const handle of handles.values()) await handle.close();
  }
  // The finished mix is written in blocks, so a long program does not need a
  // second buffer the size of the whole mix.
  const handle = await open(target, "wx", 0o600);
  try {
    for (let start = 0; start < total; start += AUDIO_BLOCK) {
      const count = Math.min(AUDIO_BLOCK, total - start);
      const written = Buffer.alloc(count * 4);
      for (let i = 0; i < count * 2; i++) written.writeInt16LE(toSample(output[start * 2 + i]!), i * 2);
      await handle.write(written);
    }
  } finally {
    await handle.close();
  }
}

async function assembleWorking(
  renderPlan: RenderPlan,
  decoded: ReadonlyMap<string, { file: string; frameOffset: number; frames: number; bytesPerFrame: number }>,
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
        const relativeFrame = entry.sourceFrame - source.frameOffset;
        if (relativeFrame < 0 || relativeFrame >= source.frames) {
          editorFailure("INVALID_ARGUMENT", `计划引用的源帧 ${entry.sourceFrame} 超出素材 ${entry.assetId} 的解码范围`);
        }
        const buffer = Buffer.alloc(source.bytesPerFrame);
        const { bytesRead } = await reader.read(
          buffer, 0, source.bytesPerFrame, relativeFrame * source.bytesPerFrame,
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
  const assetRates = options.assetRates ?? new Map<string, number>();
  const sampleRate = options.sampleRate ?? 48000;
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
    // Compute the tightest source frame window used per asset so partial
    // previews never decode or stage unused portions of long source files.
    const assetRanges = new Map<string, { min: number; max: number }>();
    for (const entry of renderPlan.frameSources) {
      const current = assetRanges.get(entry.assetId);
      if (!current) {
        assetRanges.set(entry.assetId, { min: entry.sourceFrame, max: entry.sourceFrame });
      } else {
        if (entry.sourceFrame < current.min) current.min = entry.sourceFrame;
        if (entry.sourceFrame > current.max) current.max = entry.sourceFrame;
      }
    }

    const decoded = new Map<string, { file: string; frameOffset: number; frames: number; bytesPerFrame: number }>();
    for (const assetId of assetIds) {
      const size = geometry.get(assetId)!;
      const target = join(directory, `decoded-${assetId}.rgb`);
      const range = assetRanges.get(assetId)!;
      const count = await decodeRaw(sources.get(assetId)!, size, target, signal, range);
      decoded.set(assetId, { file: target, frameOffset: range.min, frames: count, bytesPerFrame: size.width * size.height * 3 });
    }

    const working = join(directory, "working.rgb");
    await assembleWorking(renderPlan, decoded, working, signal);
    // Release intermediate per-asset raw dumps before encoding to bound peak staging disk.
    await Promise.all([...decoded.values()].map(entry => unlink(entry.file).catch(() => undefined)));

    // Audio is assembled from the plan's sample intervals when the encoding
    // asks for sound. An encoding that wants no sound produces no track.
    const wantsAudio = renderPlan.encoding.kind === "h264" || renderPlan.encoding.kind === "hevc"
      ? renderPlan.encoding.audio === "aac"
      : renderPlan.encoding.kind === "prores" || renderPlan.encoding.kind === "lossless"
        ? renderPlan.encoding.audio === "pcm"
        : renderPlan.encoding.kind === "pcm" || renderPlan.encoding.kind === "wav" || renderPlan.encoding.kind === "flac";
    const hasAudio = wantsAudio && renderPlan.audio.length > 0;
    const audioWorking = join(directory, "working.s16");
    if (hasAudio) {
      await assembleAudio(
        renderPlan, sources, assetRates, sampleRate, audioWorking, signal,
      );
    }

    let captionsFile: string | undefined;
    if (renderPlan.captions.length > 0) {
      const srt = buildCaptionsSrt(renderPlan);
      if (srt.length > 0) {
        captionsFile = join(directory, "captions.srt");
        await writeFile(captionsFile, srt, "utf-8");
      }
    }

    const { profile } = renderPlan;
    const size = { width: profile.width, height: profile.height };
    const baseInputCount = hasAudio ? 2 : 1;
    const composite = buildCompositeGraph(renderPlan, sources, baseInputCount, captionsFile);
    const output = join(directory, outputName(renderPlan.encoding));
    const args = [
      ...WORKING_GUARD,
      "-threads", String(RENDER_LIMITS.threads),
      "-f", "rawvideo", "-pix_fmt", "rgb24",
      "-s", `${size.width}x${size.height}`,
      "-framerate", workingRate(renderPlan),
      "-i", working,
      // The audio working stream is an input of its own, so the picture and
      // the sound are muxed from what the plan described rather than from
      // whatever a decoder would have produced.
      ...(hasAudio
        ? ["-f", "s16le", "-ar", String(sampleRate), "-ac", "2", "-i", audioWorking]
        : []),
      ...composite.extraInputArgs,
      ...composite.filterArgs,
      ...(composite.videoMap ? ["-map", composite.videoMap, ...(hasAudio ? ["-map", "1:a:0"] : [])] : []),
      ...encodingArgs(renderPlan.encoding),
      "-y", output,
    ];
    // The container follows the encoding. A lossless reference goes into a
    // container that keeps it lossless, ProRes into QuickTime, and audio into
    // the container its codec belongs to.
    const container = containerOf(renderPlan.encoding);
    if (container) args.splice(args.length - 2, 0, "-f", container);

    const estimate = options.memoryEstimate ?? 256 * 1024 * 1024;
    let diagnostics = "";
    // The encoder reads only the working streams this process just wrote and
    // writes only its output, all inside the staging directory.
    const encoderInputs = [working, ...(hasAudio ? [audioWorking] : []), ...composite.extraInputFiles];
    await guardMemory(estimate, signal, child => runIsolated({
      program: "ffmpeg",
      stage: directory,
      inputs: encoderInputs,
      args,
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
