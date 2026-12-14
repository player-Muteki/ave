import { z } from "zod";
import { FrameSchema, IdSchema, RangeSchema, editorFailure, type Asset } from "@ave/contracts";
import type { FrameIndex } from "./frame-index.js";
import { frameOptions, frameSheet } from "./frame-sheet.js";
import { mediaInput } from "./media.js";
import { meter, readLoudness } from "./loudness.js";
import { AnalysisLog, AudioAnalysis, EventPage, sampleRate } from "./observation-stream.js";
import { binaries, run } from "./process.js";
import { guardMemory } from "./resource-budget.js";

const source = { asset: IdSchema };
const paged = { ...source, offset: FrameSchema.default(0) };
export const ObservationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("info"), ...source }),
  z.strictObject({ kind: z.literal("timing"), ...paged, range: RangeSchema.optional() }),
  z.strictObject({ kind: z.literal("cuts"), ...paged, threshold: z.number().min(0.1).max(100).default(8) }),
  z.strictObject({ kind: z.literal("frames"), ...source, ...frameOptions }),
  z.strictObject({
    kind: z.literal("audio"), ...paged, start: z.number().nonnegative().default(0),
    end: z.number().positive().optional(), silenceDb: z.number().min(-100).max(0).default(-35),
  }),
]);
export type Observation = z.input<typeof ObservationSchema>;
type Evidence = { details: Record<string, unknown>; image?: Buffer };

export async function observe(
  asset: Asset, file: string, input: Observation, signal?: AbortSignal, index?: FrameIndex,
): Promise<Evidence> {
  const query = ObservationSchema.parse(input);
  if (query.kind === "info") return { details: { ...asset.info, item: asset.item, name: asset.name } };
  const audio = query.kind === "audio";
  if (audio && !asset.info.audio) editorFailure("INVALID_ARGUMENT", "素材没有音轨");
  if (!audio && !asset.info.video) editorFailure("INVALID_ARGUMENT", "素材没有画面");
  const estimate = 192 * 1024 ** 2 + (audio ? 0 : asset.info.width * asset.info.height * 32);
  return guardMemory(estimate, signal ?? new AbortController().signal, async child => {
    if (query.kind === "timing") {
      if (!index) editorFailure("CAPABILITY_UNAVAILABLE", "当前检查未连接帧索引");
      return index.timing(asset, file, query.offset, query.range, child);
    }
    if (query.kind === "frames") return frameSheet(asset, file, query, child);
    const exec = async (args: string[], log: AnalysisLog, onOutput?: (chunk: Buffer) => void) => {
      await run(binaries.ffmpeg, [
        "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-xerror", ...mediaInput, "-i", file, ...args,
      ], { signal: child, timeout: 1800_000, onOutput, onErrorOutput: text => log.accept(text) });
      log.finish();
    };
    const { offset } = query;
    if (query.kind === "cuts") {
      const cuts = new EventPage<{ score: number; seconds: number }>(offset);
      const log = new AnalysisLog(line => {
        const event = /lavfi\.scd\.score:\s*([\d.]+), lavfi\.scd\.time:\s*([+\-.\deE]+)/.exec(line);
        if (event) cuts.add({ score: Number(event[1]), seconds: Number(event[2]) });
      });
      await exec(["-map", "0:V:0", "-an", "-vf", "scdet=threshold=" + query.threshold, "-f", "null", "-"], log);
      return { details: { cuts: cuts.items, total: cuts.count, next: cuts.next, threshold: query.threshold, truncated: false } };
    }
    const { start, end } = query;
    if (end !== undefined && end <= start) editorFailure("INVALID_ARGUMENT", "音频结束时间必须晚于开始时间");
    const silence = new EventPage<{ start: number; end: number }>(offset);
    let quiet: number | undefined;
    const log = new AnalysisLog(line => {
      const event = /silence_(start|end):\s*([+\-.\deE]+)/.exec(line);
      if (!event) return;
      const time = start + Number(event[2]);
      if (event[1] === "start") quiet = time;
      else if (quiet !== undefined) {
        silence.add({ start: quiet, end: time });
        quiet = undefined;
      }
    });
    const analysis = new AudioAnalysis(start, offset);
    const trim = "atrim=start=" + start + (end === undefined ? "" : ":end=" + end);
    await exec([
      "-map", "0:a:0", "-vn", "-af", trim + ",asetpts=PTS-STARTPTS,silencedetect=n=" + query.silenceDb + "dB:d=0.25," + meter,
      "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-",
    ], log, chunk => analysis.accept(chunk));
    const measured = analysis.finish();
    return { details: {
      start, end: start + measured.samples / sampleRate, ...measured, loudness: readLoudness(log.tail),
      silence: silence.items, silenceCount: silence.count, next: analysis.onsets.next ?? silence.next,
    } };
  });
}
