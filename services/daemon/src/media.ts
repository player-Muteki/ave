import { extname } from "node:path";
import { z } from "zod";
import { RateSchema, editorFailure, type Rate } from "@ave/contracts/native";
import { binaries, run } from "./runtime.js";

const MediaInfoSchema = z.strictObject({
  format: z.string(), duration: z.number().nonnegative(), frames: z.int().nonnegative().nullable(),
  width: z.int().nonnegative(), height: z.int().nonnegative(), fps: RateSchema.nullable(),
  timeBase: RateSchema.optional(), rotation: z.number().optional(),
  video: z.boolean(), audio: z.boolean(), sampleRate: z.int().nonnegative(),
  streams: z.array(z.strictObject({
    type: z.string(), codec: z.string(), channels: z.int().nonnegative().optional(), sampleRate: z.int().nonnegative().optional(),
  })),
});
export type MediaInfo = z.infer<typeof MediaInfoSchema>;

const stream = z.object({
  index: z.int().optional(), codec_type: z.string(), codec_name: z.string().optional(),
  width: z.number().optional(), height: z.number().optional(), sample_rate: z.string().optional(),
  avg_frame_rate: z.string().optional(), r_frame_rate: z.string().optional(), time_base: z.string().optional(),
  nb_frames: z.string().optional(), channels: z.number().optional(),
  side_data_list: z.array(z.object({ rotation: z.number().optional(), displaymatrix: z.string().optional() })).optional(),
  disposition: z.object({ attached_pic: z.number().optional() }).optional(),
});
const probeResult = z.object({
  format: z.object({ format_name: z.string(), duration: z.string().optional() }),
  streams: z.array(stream),
  stream_groups: z.array(z.object({
    index: z.int().nonnegative(), type: z.string(), disposition: z.object({ default: z.number().optional() }).optional(),
    components: z.array(z.object({
      width: z.int().optional(), height: z.int().optional(),
      subcomponents: z.array(z.object({ stream_index: z.int().optional() })).optional(),
    })).optional(),
  })).optional(),
});

function ratio(value?: string) {
  const [num, den] = (value ?? "").split("/").map(Number);
  return num > 0 && den > 0 ? { num, den } : undefined;
}

export function seconds(frame: number, rate: Rate) {
  return frame * rate.den / rate.num;
}

export function mediaType(name: string): string {
  const types: Record<string, string> = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
    ".webm": "video/webm", ".avi": "video/x-msvideo", ".mxf": "application/mxf", ".mts": "video/mp2t",
    ".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
    ".aac": "audio/aac", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".heic": "image/heic", ".heif": "image/heif", ".avif": "image/avif",
    ".srt": "application/x-subrip", ".vtt": "text/vtt",
    ".webp": "image/webp", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff", ".gif": "image/gif",
  };
  return types[extname(name).toLowerCase()] ?? "application/octet-stream";
}

// No playlists, URL protocols, nested concat manifests or arbitrary data files.
export const probeInput = [
  // Decoder thread pools also hold decoded frames. Bound their memory on
  // high-core-count hosts, including when ffprobe is building a frame index.
  "-threads", "2", "-protocol_whitelist", "file,pipe",
  "-format_whitelist", [
    "mov,mp4,m4a,3gp,3g2,mj2", "matroska,webm", "avi", "mpeg", "mpegts", "mxf", "flv", "h264", "hevc",
    "ogg", "mp3", "wav", "aiff", "aac", "flac", "ac3", "eac3", "asf", "m4v", "dv", "yuv4mpegpipe",
    "png_pipe", "bmp_pipe", "webp_pipe", "jpeg_pipe", "tiff_pipe", "exr_pipe", "gif", "apng", "image2",
  ].join(","),
];

export const mediaInput = ["-filter_threads", "2", "-filter_complex_threads", "2", ...probeInput];

export async function probe(file: string, signal?: AbortSignal): Promise<MediaInfo> {
  return (await probeAsset(file, signal)).info;
}

export async function probeAsset(file: string, signal?: AbortSignal) {
  const data = await run(binaries.ffprobe, [
    "-v", "error", ...probeInput, "-show_format", "-show_streams", "-show_entries",
    "stream_group=index,type:stream_group_component=width,height:subcomponent=stream_index:stream_group_disposition=default",
    "-of", "json", file,
  ], { signal });
  return parseProbe(JSON.parse(data.toString()));
}

// Auto-rotating each HEIF tile before assembly changes tile positions and
// crop dimensions. Apply the display matrix once to the assembled image.
function gridTransform(rotation: number, matrix?: string) {
  const values = matrix?.trim().split("\n").map(row => row.split(":")[1]?.trim().split(/\s+/).map(Number));
  if (values?.[0] && values[1]) {
    const [[a, b], [c, d]] = values;
    if (a * d < b * c) {
      if (b !== 0) return b > 0 ? "transpose=clock,hflip" : "transpose=cclock,hflip";
      return a < 0 ? "hflip" : "vflip";
    }
  }
  if (Math.abs(rotation) === 180) return "hflip,vflip";
  if (Math.abs(rotation) === 90) return rotation < 0 ? "transpose=clock" : "transpose=cclock";
  return "null";
}

export function parseProbe(input: unknown) {
  const { streams, format, stream_groups } = probeResult.parse(input);
  const grids = stream_groups?.filter(g => g.type === "Tile Grid");
  const primary = grids?.find(g => g.disposition?.default) ?? grids?.[0];
  const picture = primary?.components?.[0];
  const tile = picture?.subcomponents?.[0]?.stream_index;
  const v = (tile === undefined ? undefined : streams.find(s => s.index === tile)) ??
    streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find(s => s.codec_type === "audio");
  if (!v && !a) editorFailure("INVALID_ARGUMENT", "素材没有可处理的音视频流");
  const display = v?.side_data_list?.find(side => side.rotation !== undefined);
  const rotation = display?.rotation ?? 0;
  const width = picture?.width ?? v?.width ?? 0;
  const height = picture?.height ?? v?.height ?? 0;
  const portrait = Math.abs(rotation) % 180 === 90;
  const timeBase = ratio(v?.time_base);
  const info = MediaInfoSchema.parse({
    format: format.format_name, duration: Number(format.duration ?? 0),
    width: portrait ? height : width, height: portrait ? width : height,
    fps: ratio(v?.avg_frame_rate) ?? ratio(v?.r_frame_rate) ?? null,
    ...(timeBase ? { timeBase } : {}), ...(rotation ? { rotation } : {}),
    frames: Number(v?.nb_frames) > 0 ? Number(v?.nb_frames) : null, video: !!v, audio: !!a,
    sampleRate: Number(a?.sample_rate ?? 0),
    streams: streams.map(s => ({ type: s.codec_type, codec: s.codec_name ?? "unknown",
      ...(s.codec_type === "audio" ? { channels: s.channels, sampleRate: Number(s.sample_rate ?? 0) } : {}),
    })),
  });
  const grid = primary && { index: primary.index, transform: gridTransform(rotation, display?.displaymatrix) };
  return { info, grid };
}
