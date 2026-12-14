import { z } from "zod";
import { FrameSchema, RangeSchema, editorFailure, type Asset } from "@ave/contracts";
import { mediaInput } from "./media.js";
import { binaries, run } from "./process.js";

export const frameOptions = {
  frames: z.array(FrameSchema).min(1).optional(),
  range: RangeSchema.optional(), stride: z.int().positive().optional(), offset: FrameSchema.default(0),
  width: z.int().min(96).max(2048).default(384),
};
export const FrameOptions = z.strictObject(frameOptions);
type FrameRequest = z.infer<typeof FrameOptions>;

function selectFrames(asset: Asset, query: FrameRequest) {
  const { frames, range, offset, width } = query;
  if (frames && range) editorFailure("INVALID_ARGUMENT", "请选择离散帧或区间之一");
  const count = asset.info.frames;
  const end = range?.end ?? count ?? 1;
  const start = range?.start ?? 0;
  if (count && end > count) editorFailure("INVALID_ARGUMENT", "区间超出素材帧数");
  // Page size only bounds the cost of one sheet. The strategy, stride and
  // total number of observations are chosen by the caller.
  const step = query.stride ?? (range ? 1 : Math.max(1, Math.ceil((end - start) / 12)));
  const capacity = Math.max(1, Math.min(48, Math.floor(8_000_000 / (width * width))));
  const explicit = frames && [...new Set(frames)].sort((a, b) => a - b);
  const length = explicit?.length ?? Math.ceil((end - start) / step);
  if (offset >= length) editorFailure("INVALID_ARGUMENT", "没有更多帧");
  const selected = Array.from({ length: Math.min(capacity, length - offset) },
    (_, i) => explicit ? explicit[offset + i] : start + (offset + i) * step);
  if (count && selected.at(-1)! >= count) editorFailure("INVALID_ARGUMENT", "帧编号超出素材");
  const next = offset + selected.length;
  return { frames: selected, next: next < length ? next : null };
}

// Align by decoded ordinal, even for VFR and nonzero source offsets. Preserve
// original showinfo PTS before assigning the temporary compositing clock.
function maskOverlay(source: string, mask: string, output: string) {
  const normalize = ",format=gbrp,settb=1/1,setpts=N";
  return [
    "[0:V:0]" + source + normalize + ",split[base][copy]",
    "[copy]lutrgb=r=val*0.45:g=val*0.45+132:b=val*0.45+118[tinted]",
    "[1:v]" + mask + ":flags=neighbor" + normalize + "[matte]",
    "[base][tinted][matte]maskedmerge," + output + "[result]",
  ].join(";");
}

// Seek directly to the anchor in the two verified rasters. Only the scaled
// image enters the tinting graph, and only the final JPEG enters the daemon.
export async function maskThumbnail(rgb: string, matte: string, width: number, height: number,
  anchor: number, signal: AbortSignal) {
  const offset = anchor * width * height;
  const raw = (file: string, format: string, bytes: number) => [
    "-f", "rawvideo", "-pixel_format", format, "-s:v", width + "x" + height, "-threads", "1",
    "-skip_initial_bytes", String(bytes), "-i", file,
  ];
  const scale = "trim=end_frame=1,scale=w='min(960,iw)':h='min(960,ih)':force_original_aspect_ratio=decrease";
  const jpeg = await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-filter_complex_threads", "2",
    ...raw(rgb, "rgb24", offset * 3), ...raw(matte, "gray", offset),
    "-filter_complex", maskOverlay(scale, scale, "format=yuv444p"), "-map", "[result]",
    "-frames:v", "1", "-c:v", "mjpeg", "-threads", "1", "-q:v", "2", "-f", "image2pipe", "-",
  ], { signal });
  if (!jpeg.length) editorFailure("QA_FAILED", "掩码锚点帧解码失败");
  return jpeg;
}

export async function frameSheet(asset: Asset, file: string, query: FrameRequest, signal?: AbortSignal,
  mask?: { file: string; start: number }) {
  const { frames, next } = selectFrames(asset, query);
  const columns = Math.ceil(Math.sqrt(frames.length));
  const rows = Math.ceil(frames.length / columns);
  const scale = Math.min(1, query.width / Math.max(asset.info.width, asset.info.height));
  const width = Math.max(2, Math.round(asset.info.width * scale));
  const height = Math.max(2, Math.round(asset.info.height * scale));
  const select = (start: number) => "select='" + frames.map(n => "eq(n," + (n - start) + ")").join("+") + "'";
  const scaleToFit = "scale=" + width + ":" + height + ":force_original_aspect_ratio=decrease";
  const sheet = [
    "format=yuv444p", "pad=" + width + ":" + height + ":(ow-iw)/2:(oh-ih)/2", "setsar=1",
    // Padding initializes even the unused cells of a partial grid.
    "tile=" + columns + "x" + rows + ":nb_frames=" + frames.length + ":padding=2:color=black",
  ].join(",");
  const source = select(0) + ",showinfo," + scaleToFit;
  let filters = ["-map", "0:V:0", "-vf", source + "," + sheet];
  if (mask) {
    const graph = maskOverlay(source, select(mask.start) + "," + scaleToFit, sheet);
    filters = ["-f", "rawvideo", "-pixel_format", "gray", "-s:v", asset.info.width + "x" + asset.info.height,
      "-threads", "1", "-i", mask.file, "-filter_complex", graph, "-map", "[result]"];
  }
  let log = "";
  const image = await run(binaries.ffmpeg, [
    "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-xerror",
    ...mediaInput, "-i", file, ...filters,
    "-an", "-frames:v", "1", "-c:v", "mjpeg", "-threads", "1", "-q:v", "2", "-f", "image2pipe", "-",
  ], { signal, timeout: 1800_000, onErrorOutput(text) { if (log.length < 2 * 1024 * 1024) log += text; } });
  const base = /config in time_base:\s*(\d+)\/(\d+)/.exec(log);
  const pts = [...log.matchAll(/\bn:\s*\d+ pts:\s*(-?\d+)\s+pts_time:/g)].map(m => Number(m[1]));
  if (!base || !image.length || pts.length !== frames.length || !pts.every(Number.isSafeInteger))
    editorFailure("RANGE_NOT_SATISFIABLE", "未能完整解码所选帧");
  const timeBase = { num: Number(base[1]), den: Number(base[2]) };
  const timestamps = pts.map(n => n * timeBase.num / timeBase.den);
  return { details: { frames, pts, timeBase, timestamps, columns, rows, width, height, padding: 2, next,
    sourceWidth: asset.info.width, sourceHeight: asset.info.height }, image };
}
