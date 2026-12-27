import type { Rate } from "@ave/contracts/native";

export { statusText } from "./status.js";

export const toSeconds = (frame: number, rate: Rate) => frame * rate.den / rate.num;
export const toFrame = (seconds: number, rate: Rate) => Math.max(0, Math.round(seconds * rate.num / rate.den));

/** Player seeking only; project timestamps always use exact rational mapping. */
export function seekSeconds(seconds: number, scale: 1000 | 1_000_000 = 1_000_000) {
  return seconds <= 0 ? 0 : Math.ceil(seconds * scale) / scale + 3e-6;
}

/** Non-drop display timecode with an integer frame field. */
export function timecode(frame: number, rate: Rate) {
  const fps = Math.max(1, Math.round(rate.num / rate.den));
  const s = Math.floor(frame / fps);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frame % fps]
    .map(n => String(n).padStart(2, "0")).join(":");
}
