import { editorFailure } from "@ave/contracts/native";
import type { QualityReport } from "./quality.js";
import { mediaInput } from "./media.js";
import { binaries, run } from "./runtime.js";

export const meter = "ebur128=peak=true:framelog=verbose";
type Measurement = NonNullable<QualityReport["loudness"]>;

/** FFmpeg prints its gate floor for silence and for a selection shorter
 * than an integration block. Neither is an integrated loudness reading. */
export function readLoudness(log: string): Measurement {
  const report = log.slice(log.lastIndexOf("] Summary:"));
  const loudness = /Integrated loudness:\s+I:\s*(-?[\d.]+) LUFS/.exec(report);
  const peak = /True peak:\s+Peak:\s*(-?[\d.]+|-inf) dBFS/.exec(report);
  if (!loudness || !peak) editorFailure("QA_FAILED", "未取得有效的响度测量");
  return {
    integratedLufs: Number(loudness[1]) <= -70 ? null : Number(loudness[1]),
    truePeakDbtp: peak[1] === "-inf" ? null : Number(peak[1]),
  };
}

export async function measureProgram(file: string, signal?: AbortSignal): Promise<Measurement> {
  // Keep the measurement separate from the all-stream timestamp check:
  // ebur128 can repacketize audio and must not conceal a gap in the master.
  let tail = "";
  await run(binaries.ffmpeg, [
    "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-xerror", ...mediaInput,
    "-i", file, "-vn", "-map", "0:a:0", "-af", meter, "-f", "null", "-",
  ], { signal, timeout: 24 * 3600_000, onErrorOutput(text) { tail = (tail + text).slice(-8192); } });
  return readLoudness(tail);
}
