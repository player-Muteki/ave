import { editorFailure } from "@ave/contracts/native";
import type { MediaInfo } from "./media.js";
import type { ExportFormat, QualityReport } from "./quality.js";
import type { VideoClock } from "./frame-index.js";

type Timing = NonNullable<QualityReport["timing"]>[number];
export type Expected = {
  frames: number; duration: number; audio: boolean;
  format?: ExportFormat; width?: number; height?: number; clock?: VideoClock;
  /**
   * How many channels the audio track must carry.
   *
   * A file whose sound was folded into one channel would still decode to the
   * right number of samples if the check only counted them, so the channel
   * count is part of what a delivery is expected to be.
   */
  channels?: number;
};
const mismatch = () => editorFailure("QA_FAILED", "解码时间戳、帧数或音轨与工程不符");

// One mux thread writes the records. Per-encoder stats would race on the
// shared pipe. Preserve the input video PTS and count interleaved S16 samples.
export const timingOptions = [
  "-c:a", "pcm_s16le",
  "-stats_mux_pre:v", "pipe:1", "-stats_mux_pre_fmt:v", "V {sidx} {n} {ptsi} {tbi} 0",
  "-stats_mux_pre:a", "pipe:1", "-stats_mux_pre_fmt:a", "A {sidx} {n} {pts} {tb} {size}",
];

export class DecodeTiming {
  private readonly streams = new Map<number, Timing>();
  private remainder = "";

  constructor(private readonly info: MediaInfo, private readonly expected: Expected) {}

  accept(chunk: Buffer) {
    const lines = (this.remainder + chunk.toString("ascii")).split("\n");
    this.remainder = lines.pop()!;
    if (this.remainder.length > 200) mismatch();
    for (const line of lines) this.consume(line.trimEnd());
  }

  private consume(line: string) {
    const match = /^([VA]) (\d+) (\d+) (-?\d+) (\d+)\/(\d+) (\d+)$/.exec(line);
    if (!match) return mismatch();
    const type = match[1] === "V" ? "video" : "audio";
    const [index, n, pts, num, den, bytes] = match.slice(2).map(Number);
    if (this.info.streams[index]?.type !== type || !num || !den || !Number.isSafeInteger(pts)) return mismatch();
    const tick = num / den;
    const time = pts * tick;
    const stream = this.streams.get(index) ?? {
      type, codec: this.info.streams[index].codec, frames: 0, samples: 0, start: time, end: 0, maxDrift: 0,
    };
    if (stream.frames !== n) return mismatch();
    if (type === "audio") {
      const { channels, sampleRate } = this.info.streams[index];
      if (!channels || num !== 1 || den !== sampleRate) return mismatch();
      const samples = bytes / (channels * 2);
      if (!samples || !Number.isSafeInteger(samples)) return mismatch();
      // Small rounding error is legal at a container boundary. Lost audio
      // blocks, late starts and jumps in the middle must never be hidden.
      const drift = Math.abs(time - stream.samples * tick);
      if (drift > Math.max(0.002, tick * 2)) return mismatch();
      stream.maxDrift = Math.max(stream.maxDrift, drift);
      stream.samples += samples;
      stream.end = (pts + samples) * tick;
    } else if (this.expected.clock) {
      const { timescale, ticks } = this.expected.clock;
      if (num !== 1 || den !== timescale || pts !== ticks[n] || n >= ticks.length - 1) return mismatch();
      stream.end = ticks[n + 1] / timescale;
    } else {
      if (!this.expected.frames) return mismatch();
      const period = this.expected.duration / this.expected.frames;
      const drift = Math.abs(time - n * period);
      if (drift > Math.min(period * 0.45, Math.max(tick, 0.0005))) return mismatch();
      stream.maxDrift = Math.max(stream.maxDrift, drift);
      stream.end = time + period;
    }
    stream.frames++;
    this.streams.set(index, stream);
  }

  finish(): QualityReport {
    const { info, expected } = this;
    if (expected.clock && (expected.clock.ticks.length !== expected.frames + 1 ||
        expected.clock.ticks.at(-1)! / expected.clock.timescale !== expected.duration ||
        Math.abs(info.duration - expected.duration) > 0.000001)) return mismatch();
    if (this.remainder.trim() || !info.duration || (expected.audio && !info.audio) ||
        info.video !== (expected.frames > 0) || Math.abs(info.duration - expected.duration) > 0.1)
      return mismatch();
    if ((expected.width && info.width !== expected.width) || (expected.height && info.height !== expected.height))
      return mismatch();
    // The channel count is checked before anything is counted: a mono file
    // with the right number of samples is still the wrong delivery.
    if (expected.audio && expected.channels !== undefined) {
      const audio = info.streams.find(stream => stream.type === "audio");
      if (!audio || audio.channels !== expected.channels) return mismatch();
    }
    const codecName = expected.format === "wav" ? "pcm_s16le" : expected.format;
    const timing = info.streams.map(({ codec, sampleRate }, i) => {
      const stream = this.streams.get(i);
      if (!stream) return mismatch();
      if (codecName && stream.type === (expected.frames ? "video" : "audio") && codec !== codecName)
        return mismatch();
      if (stream.type === "video" && stream.frames !== expected.frames) return mismatch();
      // A lossy codec can pad the last packet even with a precise timeline.
      const padding = codec === "aac" || codec === "mp3" ? 1152 / (sampleRate || 44100) : 0;
      if (Math.abs(stream.end - expected.duration) > Math.max(0.003, padding)) return mismatch();
      return stream;
    });
    return { timing, streams: timing.length, decodedFrames: timing.find(t => t.type === "video")?.frames ?? 0,
      ...(info.video ? { width: info.width, height: info.height } : {}),
      audio: info.audio, video: info.video, duration: info.duration, checkedAt: Date.now() };
  }
}
