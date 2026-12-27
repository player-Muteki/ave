/**
 * Native media registration.
 *
 * A native project references its media by content hash and records what the
 * engine needs to place it: the video time base, the audio rate, the display
 * geometry and the colour description. None of that is inferred at render time,
 * so a project means the same thing on every workstation.
 *
 * Registration never modifies the original. The bytes are copied into the
 * content-addressed store once, and every later check compares against the
 * hash the project recorded.
 */
import { z } from "zod";
import { PresentationIndex, Ratio, type FrameSpan } from "@ave/project-model";
import type { ContentAddressedStore } from "@ave/cas";
import { editorFailure, type BlobRef } from "@ave/contracts/native";
import { probeAsset, type MediaInfo } from "../media.js";
import { FrameIndex } from "../frame-index.js";
import { rejectLegacyProjectContents, rejectLegacyProjectName } from "./input.js";

/** What a native project records about one media file. */
export interface NativeAsset {
  readonly id: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly bytes: string;
  readonly videoTimeBase?: readonly [number, number];
  readonly audioRate?: number;
  readonly audioChannels?: number;
  readonly geometry?: {
    readonly codedSize: readonly [number, number];
    readonly rotation: 0 | 90 | 180 | 270;
    readonly pixelAspect: readonly [number, number];
  };
  readonly color?: {
    readonly primaries: string;
    readonly transfer: string;
    readonly matrix?: string;
  };
  /** Number of decoded frames, when the file has a picture. */
  readonly frames?: number;
}

const ProbeSchema = z.object({
  streams: z.array(z.object({
    codec_type: z.string(),
    codec_name: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    sample_aspect_ratio: z.string().optional(),
    sample_rate: z.string().optional(),
    channels: z.number().optional(),
    time_base: z.string().optional(),
    r_frame_rate: z.string().optional(),
    avg_frame_rate: z.string().optional(),
    color_primaries: z.string().optional(),
    color_transfer: z.string().optional(),
    color_space: z.string().optional(),
    side_data_list: z.array(z.object({
      rotation: z.number().optional(),
    })).optional(),
  })),
});

function exactRatio(value: string | undefined): readonly [number, number] | undefined {
  if (!value) return undefined;
  const [num, den] = value.split("/").map(Number);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return undefined;
  // Reduce, because a snapshot stores ratios in lowest terms.
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(num, den);
  return [num / divisor, den / divisor];
}

function aspectRatio(value: string | undefined): readonly [number, number] {
  if (!value) return [1, 1];
  const normalized = value.includes(":") ? value.replace(":", "/") : value;
  return exactRatio(normalized) ?? [1, 1];
}

/**
 * Read the stream details a native project records.
 *
 * The shared probe result summarises basic stream data and drops the colour
 * description and rotation side data, both of which a native project records
 * so the same work means the same thing everywhere.
 */
async function streamDetails(file: string, signal?: AbortSignal): Promise<unknown> {
  const { run, binaries } = await import("../runtime.js");
  const { probeInput } = await import("../media.js");
  const data = await run(binaries.ffprobe, [
    "-v", "error", ...probeInput, "-show_streams", "-of", "json", file,
  ], { signal });
  return JSON.parse(data.toString());
}

/** Convert a probe result into what a native project records. */
export function describeMedia(info: MediaInfo, raw: unknown): Omit<NativeAsset, "id" | "sha256" | "mediaType" | "bytes"> {
  const probe = ProbeSchema.safeParse(raw);
  const video = probe.success ? probe.data.streams.find(s => s.codec_type === "video") : undefined;
  const audio = probe.success ? probe.data.streams.find(s => s.codec_type === "audio") : undefined;
  const rotationRaw = video?.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? 0;
  const rotation = (([0, 90, 180, 270] as const).find(r => Math.abs(rotationRaw) % 360 === r) ?? 0) as 0 | 90 | 180 | 270;
  const coded: readonly [number, number] = [info.width, info.height];
  const timeBase = exactRatio(video?.time_base) ?? (info.timeBase ? [info.timeBase.num, info.timeBase.den] as const : undefined);
  return {
    ...(timeBase ? { videoTimeBase: timeBase } : {}),
    // Only a real audio stream counts. The container reports a sample rate
    // even when there is no audio track, and treating that as sound would make
    // a silent render fail its own decode check.
    ...(audio?.sample_rate ? { audioRate: Number(audio.sample_rate) } : {}),
    ...(audio?.channels ? { audioChannels: audio.channels } : {}),
    geometry: { codedSize: coded, rotation, pixelAspect: aspectRatio(video?.sample_aspect_ratio) },
    ...(video?.color_primaries || video?.color_transfer
      ? {
          color: {
            primaries: video.color_primaries ?? "unknown",
            transfer: video.color_transfer ?? "unknown",
            ...(video.color_space ? { matrix: video.color_space } : {}),
          },
        }
      : {}),
    ...(info.frames !== null ? { frames: info.frames } : {}),
  };
}

export interface RegisterOptions {
  readonly id: string;
  readonly mediaType: string;
}

/**
 * Register a file as native media.
 *
 * The file is copied into the store, probed, and described. The caller keeps
 * the returned hash; every later check compares against it.
 */
export async function registerStoredMedia(
  cas: ContentAddressedStore,
  blob: BlobRef,
  options: Pick<RegisterOptions, "id">,
  signal?: AbortSignal,
): Promise<NativeAsset> {
  if (!await cas.verifyBlob(blob)) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "存储媒体已丢失或校验失败");
  }
  await rejectLegacyProjectContents(cas, blob);
  const path = cas.pathFor(blob);
  const { info } = await probeAsset(path, signal);
  const raw = await streamDetails(path, signal);
  return {
    id: options.id,
    sha256: blob.sha256,
    mediaType: blob.mediaType,
    bytes: blob.bytes,
    ...describeMedia(info, raw),
  };
}

export async function registerMedia(
  cas: ContentAddressedStore,
  file: string,
  options: RegisterOptions,
  signal?: AbortSignal,
): Promise<NativeAsset> {
  rejectLegacyProjectName(file);
  const blob = await cas.importFile(file, options.mediaType);
  return registerStoredMedia(cas, blob, options, signal);
}

/**
 * Check that the stored media is still the media the project recorded.
 *
 * A missing or replaced file must stop a render before anything is produced,
 * because a plan built from one picture and rendered from another would
 * produce a delivery that does not match its own project.
 */
export async function verifyNativeMedia(cas: ContentAddressedStore, asset: NativeAsset): Promise<boolean> {
  // CAS verifies through a bounded stream and rejects writable or replaced
  // objects. Never read an entire source movie just to compare its hash.
  return cas.verifyBlob({
    sha256: asset.sha256,
    bytes: asset.bytes,
    mediaType: asset.mediaType,
  });
}

/** Build the presentation index a native asset needs for frame selection. */
export async function presentationIndex(
  index: FrameIndex,
  asset: NativeAsset,
  file: string,
  signal?: AbortSignal,
): Promise<PresentationIndex> {
  if (!asset.videoTimeBase) {
    editorFailure("INVALID_ARGUMENT", `素材 ${asset.id} 没有视频时基，无法建立呈现索引`);
  }
  const header = await index.ensure(asset.sha256, file, signal);
  const spans: FrameSpan[] = [];
  const clock = await index.clock(
    {
      id: asset.id,
      name: asset.id,
      item: 1,
      source: { sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType },
      info: {
        format: "", duration: 0, frames: header.frames,
        width: asset.geometry?.codedSize[0] ?? 0,
        height: asset.geometry?.codedSize[1] ?? 0,
        fps: null, timeBase: { num: asset.videoTimeBase[0], den: asset.videoTimeBase[1] },
        video: true, audio: !!asset.audioRate, sampleRate: asset.audioRate ?? 0,
        streams: [],
      },
    },
    file,
    { start: 0, end: header.frames },
    signal ?? new AbortController().signal,
  );
  for (let i = 0; i < clock.ticks.length - 1; i++) {
    spans.push({ pts: BigInt(clock.ticks[i]!), duration: BigInt(clock.ticks[i + 1]! - clock.ticks[i]!) });
  }
  return PresentationIndex.of(spans, Ratio.reduced(asset.videoTimeBase[0], asset.videoTimeBase[1]));
}

export type { BlobRef };
