import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const fpsModeSupport = new Map<string, Promise<boolean>>();

export type FfmpegOutputTimingMode = "vfr" | "passthrough" | "cfr";

/**
 * Image readers: every one of these demuxers turns a single file into exactly one
 * picture, and only they accept `-loop 1`. FFmpeg names them `*_pipe` (plus the
 * `image2` family), so an import whose container is one of them is a still.
 * FilmCraft draws the same line at import time and stores `MediaKind::Still`.
 */
const STILL_DEMUXERS = new Set(["image2", "image2pipe"]);

export function isStillDemuxer(formatName: string | undefined): boolean {
  if (!formatName) return false;
  // FFmpeg reports `png_pipe`, `jpeg_pipe`, … for a lone picture; `image2` for a
  // numbered sequence read as one file. Everything else is a timed container.
  for (const name of formatName.split(",")) {
    const demuxer = name.trim();
    if (STILL_DEMUXERS.has(demuxer) || demuxer.endsWith("_pipe")) return true;
  }
  return false;
}

/** Feature detection keeps the daemon usable with both legacy and current FFmpeg. */
export function helpSupportsFpsMode(help: string): boolean {
  return /(?:^|\r?\n)\s*-fps_mode(?:\s|:|\[)/.test(help);
}

function detectFpsMode(ffmpeg: string): Promise<boolean> {
  const cached = fpsModeSupport.get(ffmpeg);
  if (cached) return cached;
  const detected = execFileAsync(ffmpeg, ["-hide_banner", "-h", "full"], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
    .then(({ stdout, stderr }) => helpSupportsFpsMode(`${stdout}\n${stderr}`))
    // FFmpeg 4.x lacks fps_mode but supports the equivalent legacy -vsync modes.
    // A genuinely missing executable still fails at the actual media operation.
    .catch(() => false);
  fpsModeSupport.set(ffmpeg, detected);
  return detected;
}

export async function ffmpegOutputTimingArgs(
  ffmpeg: string,
  mode: FfmpegOutputTimingMode,
): Promise<[string, FfmpegOutputTimingMode]> {
  return [(await detectFpsMode(ffmpeg)) ? "-fps_mode" : "-vsync", mode];
}
