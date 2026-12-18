import { join } from "node:path";
import type { ContentAddressedStore } from "@ave/cas";
import { editorFailure, type Asset, type BlobRef, type MediaInfo } from "@ave/contracts";
import { z } from "zod";
import { mediaInput, probe, probeInput } from "./media.js";
import { binaries, run } from "./process.js";
import { guardMemory } from "./resource-budget.js";
import type { Staging } from "./staging.js";

const sideData = z.object({ frames: z.array(z.object({
  side_data_list: z.array(z.object({ side_data_type: z.string(), rotation: z.number().optional() })).optional(),
})) });

// EXIF orientation may be attached only to the decoded frame, not the stream.
async function cameraMetadata(file: string, signal: AbortSignal) {
  const data = await run(binaries.ffprobe, [
    "-v", "error", ...probeInput, "-select_streams", "V:0", "-read_intervals", "%+#1",
    "-show_entries", "frame=width,height:frame_side_data=side_data_type,rotation", "-of", "json", file,
  ], { signal });
  return sideData.parse(JSON.parse(data.toString())).frames[0]?.side_data_list ?? [];
}

// FFmpeg 9.1 exposes AV_FRAME_DATA_EXIF as 31 without a named sidedata option.
// Remove camera tags and the baked-in orientation while retaining ICC profiles.
const clean = "sidedata=mode=delete:type=DISPLAYMATRIX,sidedata=mode=delete:type=31,metadata=mode=delete";

// FilmCraft classifies stills by extension. Its current importer does not
// recognize HEIF or AVIF. Keep the camera file and the full-size edit separate.
export async function prepareStill(cas: ContentAddressedStore, staging: Staging, source: BlobRef, info: MediaInfo,
  grid?: { index: number; transform: string }):
  Promise<Pick<Asset, "source" | "editSource" | "info">> {
  const phone = /^image\/(heic|heif|avif)$/.test(source.mediaType);
  if (!grid && !source.mediaType.startsWith("image/")) return { source, info };
  if (!info.video || info.audio || info.frames !== 1) {
    if (!grid && !phone) return { source, info };
    editorFailure("INVALID_ARGUMENT", "相册图片包含多帧或音轨，请以视频格式导入");
  }
  const input = cas.pathFor(source);
  const estimate = 128 * 1024 ** 2 + info.width * info.height * 40;
  const parent = new AbortController().signal;
  if (!grid) {
    const tags = await guardMemory(estimate, parent, signal => cameraMetadata(input, signal));
    if (!phone && !info.rotation && !tags.some(t => t.rotation !== undefined || t.side_data_type === "EXIF metadata"))
      return { source, info };
    const rotation = tags.find(t => t.rotation !== undefined)?.rotation;
    if (rotation && !info.rotation) {
      const portrait = Math.abs(rotation) % 180 === 90;
      info = { ...info, rotation, ...(portrait ? { width: info.height, height: info.width } : {}) };
    }
  }

  // A media picker can retain the camera file name after converting to JPEG.
  const codec = info.streams.find(s => s.type === "video")?.codec;
  const type = codec === "mjpeg" ? "image/jpeg" : codec === "png" ? "image/png" : source.mediaType;
  const dir = await staging.create("frame");
  try {
    const output = join(dir, "edit.png");
    await guardMemory(estimate, parent, signal => run(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", ...mediaInput, ...(grid ? ["-threads", "1", "-noautorotate"] : []),
      "-i", input,
      ...(grid ? ["-filter_complex", `[0:g:${grid.index}]${grid.transform},${clean}[photo]`, "-map", "[photo]"] : ["-vf", clean]),
      "-map_metadata", "-1", "-frames:v", "1", "-pix_fmt", "rgba64be", "-c:v", "png",
      "-threads", "1", "-compression_level", "3", "-f", "image2", "-update", "1", output,
    ], { signal }));
    const decoded = await probe(output);
    if (decoded.width !== info.width || decoded.height !== info.height)
      editorFailure("QA_FAILED", "照片解码尺寸与原片不一致");
    const png = await cas.importFile(output, "image/png");
    return { source: { ...source, mediaType: type }, info, editSource: { ...png, mediaType: "image/png" } };
  } finally {
    await staging.release(dir);
  }
}
