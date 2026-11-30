/**
 * Caption text on the way out of the daemon: the SRT cue list the metadata
 * sidecar is built from, and the delivery sidecar file FilmCraft writes next to
 * an export (`ExportSettings.caption_sidecar` = `srt` | `vtt`).
 *
 * Both formats are plain text with a clock; the only real differences are the
 * millisecond separator (`,` for SRT, `.` for VTT), the cue counter (SRT numbers
 * its cues, VTT must not) and the `WEBVTT` header. Cues are measured on the
 * *delivered* clock: an export range rebases the origin, so a cue is shifted and
 * cropped exactly like the picture.
 */
import type { Rational } from "@ave/contracts";
import { rationalAdd, rationalCompare, rationalSub } from "@ave/domain";

export type CaptionFileFormat = "srt" | "vtt";

export interface CaptionClock {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

const ZERO: Rational = { num: "0", den: "1" };

/** Seconds of a rational, as a number (the clock below is millisecond-exact). */
export function rationalSeconds(value: Rational): number {
  const den = Number(value.den);
  return den === 0 ? 0 : Number(value.num) / den;
}

/**
 * A cue as the delivered file sees it: shifted back by the export range's start,
 * cropped to its length, and dropped when nothing of it is left. FilmCraft does
 * the same in `write_sidecar` (`cue.end = min(cue.end, range.duration)`).
 */
export function deliveredCue<T extends { range: { start: Rational; duration: Rational } }>(
  cue: T,
  shift: Rational,
  limit: Rational | undefined,
): T | null {
  const start = rationalSub(cue.range.start, shift);
  const end = rationalSub(rationalAdd(cue.range.start, cue.range.duration), shift);
  const from = rationalCompare(start, ZERO) > 0 ? start : ZERO;
  const to = limit && rationalCompare(end, limit) > 0 ? limit : end;
  if (rationalCompare(to, from) <= 0) return null;
  return { ...cue, range: { start: from, duration: rationalSub(to, from) } };
}

/**
 * `HH:MM:SS,mmm` (SRT) or `HH:MM:SS.mmm` (VTT). The whole instant is rounded
 * once: rounding only the sub-second part can turn 1.9996 s into `:1000`, which
 * no reader accepts.
 */
export function captionClock(seconds: number, separator: "," | "."): string {
  const total = Math.max(0, Math.round(seconds * 1000));
  const ms = total % 1000;
  const sec = Math.floor(total / 1000) % 60;
  const min = Math.floor(total / 60_000) % 60;
  const hour = Math.floor(total / 3_600_000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(hour)}:${pad(min)}:${pad(sec)}${separator}${pad(ms, 3)}`;
}

/** One caption's text with a single, predictable line structure. */
export function captionText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** The cue list of a file, in program order, as `CaptionClock` values. */
export function captionClocks(cues: readonly CaptionClock[]): CaptionClock[] {
  return cues
    .map((cue) => ({ ...cue, text: captionText(cue.text) }))
    .filter((cue) => cue.text.length > 0 && cue.endSeconds > cue.startSeconds)
    .sort((a, b) => a.startSeconds - b.startSeconds);
}

/**
 * Render a caption file. SRT numbers its cues and separates milliseconds with a
 * comma; WebVTT starts with `WEBVTT`, keeps cues unnumbered and uses a dot.
 */
export function captionFileText(cues: readonly CaptionClock[], format: CaptionFileFormat): string {
  const separator = format === "srt" ? "," : ".";
  const blocks = captionClocks(cues).map((cue, index) => {
    const timing = `${captionClock(cue.startSeconds, separator)} --> ${captionClock(cue.endSeconds, separator)}`;
    return format === "srt"
      ? `${index + 1}\n${timing}\n${cue.text}\n`
      : `${timing}\n${cue.text}\n`;
  });
  const body = blocks.join("\n");
  return format === "vtt" ? `WEBVTT\n\n${body}` : body;
}
