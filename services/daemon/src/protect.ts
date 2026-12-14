import { createHash } from "node:crypto";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { editorFailure, type JobResult } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { decodeCheck } from "./delivery.js";
import type { VideoClock } from "./frame-index.js";
import { binaries, run } from "./process.js";
import { checkOutput } from "./worker-output.js";
import type { WorkerContext } from "./workers.js";

async function readExact(file: FileHandle, count: number) {
  const buffer = Buffer.alloc(count);
  for (let pos = 0; pos < count;) {
    const { bytesRead } = await file.read(buffer, pos, count - pos);
    if (!bytesRead) editorFailure("QA_FAILED", "合成源不完整");
    pos += bytesRead;
  }
  return buffer;
}

// Use the decoded original as the base. No model output outside the permitted
// raster participates, including when a model rewrites the entire frame.
async function composite(ctx: WorkerContext) {
  const { dir, width, height, frames, signal } = ctx;
  const pixels = width * height * frames;
  await checkOutput(join(dir, "candidate.rgb"), 3 * pixels);
  await checkOutput(join(dir, "mask.gray"), pixels);
  const handles: FileHandle[] = [];
  const digest = createHash("sha256");
  let protectedPixels = 0, changedPixels = 0;
  const file = join(dir, "protected.rgb");
  try {
    for (const name of ["source.rgb", "candidate.rgb", "mask.gray"]) handles.push(await open(join(dir, name), "r"));
    const out = await open(file, "wx", 0o600);
    handles.push(out);
    for (let at = 0; at < pixels;) {
      signal.throwIfAborted();
      const n = Math.min(pixels - at, 512 * 1024);
      const [source, candidate, mask] = await Promise.all([
        readExact(handles[0], n * 3), readExact(handles[1], n * 3), readExact(handles[2], n),
      ]);
      for (let i = 0; i < n; i++) {
        if (!mask[i]) { protectedPixels++; continue; }
        if (mask[i] !== 255) editorFailure("QA_FAILED", "保护掩码无效");
        const k = 3 * i;
        if (source[k] !== candidate[k] || source[k + 1] !== candidate[k + 1] || source[k + 2] !== candidate[k + 2]) {
          changedPixels++;
          source[k] = candidate[k];
          source[k + 1] = candidate[k + 1];
          source[k + 2] = candidate[k + 2];
        }
      }
      digest.update(source);
      await out.writeFile(source);
      at += n;
    }
  } finally {
    await Promise.all(handles.map(h => h.close()));
  }
  if (!changedPixels) editorFailure("QA_FAILED", "目标范围内没有可见变化");
  return { file, protectedPixels, changedPixels, expected: digest.digest("hex") };
}

// Keep a constant-rate shot to one expression. For VFR use a balanced
// decision tree in a filter file to avoid recursion and command-line limits.
function presentation(ticks: number[], from: number, to: number): string {
  const step = ticks[from + 1] - ticks[from];
  for (let i = from + 1; i < to; i++) {
    if (ticks[i + 1] - ticks[i] === step) continue;
    const mid = Math.floor((from + to) / 2);
    return "if(lt(N," + mid + ")," + presentation(ticks, from, mid) + "," + presentation(ticks, mid, to) + ")";
  }
  return to - from === 1 ? String(ticks[from]) : ticks[from] + "+(N-" + from + ")*" + step;
}

export async function protect(cas: ContentAddressedStore, ctx: WorkerContext, clock: VideoClock): Promise<JobResult> {
  const { width, height, frames, signal, step, dir } = ctx;
  const { ticks, timescale } = clock;
  step("原像素回贴保护区");
  const { file, protectedPixels, changedPixels, expected } = await composite(ctx);
  // FilmCraft 0.21 accepts qtrle at import but renders offline placeholders.
  // Only use a lossless format both its renderer and FFmpeg decode as RGB24.
  const result = join(dir, "generated.mov");
  const opts = { signal, timeout: 6 * 3600_000 };
  const filter = join(dir, "timestamps.txt");
  await writeFile(filter, "settb=1/" + timescale + ",setpts='" + presentation(ticks, 0, frames) + "'", { flag: "wx" });
  // The MOV muxer derives each duration from the next PTS except for the last
  // sample, for which it uses the input packet duration.
  const lastRate = timescale + "/" + (ticks[frames] - ticks[frames - 1]);
  await run(binaries.ffmpeg, [
    "-v", "error", "-nostdin", "-xerror", "-format_whitelist", "rawvideo",
    "-f", "rawvideo", "-s:v", width + "x" + height, "-pixel_format", "rgb24",
    "-framerate", lastRate, "-i", file, "-/vf", filter, "-fps_mode", "passthrough",
    "-enc_time_base", "filter", "-video_track_timescale", String(timescale),
    "-c:v", "rawvideo", "-pix_fmt", "rgb24", "-threads", "2", result,
  ], opts);
  step("解码并逐像素核对无损成品");
  const hash = await run(binaries.ffmpeg, [
    "-v", "error", "-nostdin", "-xerror", "-i", result, "-map", "0:v:0", "-pix_fmt", "rgb24",
    "-fps_mode", "passthrough", "-f", "hash", "-hash", "sha256", "pipe:1",
  ], opts);
  if (hash.toString().trim() !== "SHA256=" + expected) editorFailure("QA_FAILED", "回读像素与保护合成结果不一致");
  const qa = await decodeCheck(result, signal, {
    audio: false, frames, width, height, clock, duration: ticks[frames] / timescale,
  });
  const blob = await cas.importFile(result, "video/quicktime");
  return { blob, qa, worker: { summary: "已核对保护区 · " + frames + " 帧", frames, protectedPixels, changedPixels } };
}
