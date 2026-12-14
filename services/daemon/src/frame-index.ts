import type { DatabaseSync } from "node:sqlite";
import { editorFailure, type Asset, type FrameRange } from "@ave/contracts";
import { Serial } from "./serial.js";
import { probeInput } from "./media.js";
import { binaries, run } from "./process.js";

const pageSize = 1024;
type Entry = [pts: number | null, duration: number | null, keyframe: boolean, type: string];
type Header = { frames: number; first: number | null };
/** Starts relative to the first selected frame plus one exclusive end tick. */
export type VideoClock = { timescale: number; ticks: number[] };
const integer = (text?: string) => text && Number.isSafeInteger(Number(text)) ? Number(text) : null;

/** One ordered frame index per source digest. Only publish the header after
 * every page has been decoded. Incomplete indexes are disposable after a crash. */
export class FrameIndex {
  private readonly serial = new Serial();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS frame_pages (
        hash TEXT NOT NULL, page INTEGER NOT NULL, doc TEXT NOT NULL, PRIMARY KEY(hash, page)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS frame_indexes (
        hash TEXT PRIMARY KEY, frames INTEGER NOT NULL, first INTEGER
      ) STRICT;
      DELETE FROM frame_pages WHERE hash NOT IN (SELECT hash FROM frame_indexes);
    `);
  }

  ensure(hash: string, file: string, signal?: AbortSignal) {
    return this.serial.run(hash, async () => {
      signal?.throwIfAborted();
      const prior = this.db.prepare("SELECT frames,first FROM frame_indexes WHERE hash=?").get(hash) as Header | undefined;
      if (prior) return prior;
      const write = this.db.prepare("INSERT INTO frame_pages VALUES(?,?,?)");
      const entries: Entry[] = [];
      let page = 0, frames = 0, remainder = "";
      let first: number | null = null;
      const flush = () => {
        if (!entries.length) return;
        write.run(hash, page++, JSON.stringify(entries));
        entries.length = 0;
      };
      const parse = (line: string) => {
        if (!line.startsWith("key_frame=")) return;
        const fields = Object.fromEntries(line.trim().split("|").map(pair => pair.split("=")));
        const pts = integer(fields.best_effort_timestamp);
        if (!frames) first = pts;
        entries.push([pts, integer(fields.duration), fields.key_frame === "1", fields.pict_type ?? "?"]);
        frames++;
        if (entries.length === pageSize) flush();
      };
      try {
        await run(binaries.ffprobe, [
          "-v", "error", ...probeInput, "-select_streams", "V:0", "-show_frames",
          "-show_entries", "frame=best_effort_timestamp,duration,key_frame,pict_type:frame_side_data=",
          "-of", "compact=p=0", file,
        ], { signal, timeout: 24 * 3600_000, onOutput: chunk => {
          const lines = (remainder + chunk.toString("ascii")).split("\n");
          remainder = lines.pop()!;
          if (remainder.length > 8192) editorFailure("QA_FAILED", "帧时间信息无效");
          for (const line of lines) parse(line);
        } });
        if (remainder) parse(remainder);
        if (!frames) editorFailure("QA_FAILED", "素材没有可解码的视频帧");
        flush();
        this.db.prepare("INSERT INTO frame_indexes VALUES(?,?,?)").run(hash, frames, first);
        return { frames, first };
      } catch (error) {
        this.db.prepare("DELETE FROM frame_pages WHERE hash=?").run(hash);
        throw error;
      }
    });
  }

  private *entries(hash: string, from: number, to: number): Generator<[number, Entry]> {
    const read = this.db.prepare("SELECT doc FROM frame_pages WHERE hash=? AND page=?");
    for (let page = Math.floor(from / pageSize); page * pageSize < to; page++) {
      const list: Entry[] = JSON.parse(String(read.get(hash, page)!.doc));
      const base = page * pageSize;
      for (let frame = Math.max(from, base); frame < Math.min(to, base + list.length); frame++)
        yield [frame, list[frame - base]];
    }
  }

  async clock(asset: Asset, file: string, range: FrameRange, signal: AbortSignal): Promise<VideoClock> {
    const { timeBase, fps } = asset.info;
    if (!timeBase) editorFailure("INVALID_ARGUMENT", "缺少原片时基");
    const { start, end } = range;
    const hash = asset.source.sha256;
    const { frames } = await this.ensure(hash, file, signal);
    if (end > frames) editorFailure("INVALID_ARGUMENT", "生成区间超出解码帧范围");
    const ticks: number[] = [];
    let origin: number | undefined;
    let lastDuration: number | null = null;
    // A packet's duration can be nominal. The next frame's PTS determines how
    // long the current one really holds, even at the end of our selection.
    for (const [, [pts, duration]] of this.entries(hash, start, Math.min(frames, end + 1))) {
      if (pts === null) editorFailure("QA_FAILED", "原片缺少显示时间戳");
      origin ??= pts;
      ticks.push((pts - origin) * timeBase.num);
      lastDuration = duration;
    }
    if (end === frames) {
      const tail = lastDuration ? lastDuration * timeBase.num :
        fps ? Math.round(timeBase.den * fps.den / fps.num) : 0;
      ticks.push(ticks.at(-1)! + tail);
    }
    if (ticks.length !== end - start + 1 ||
        ticks.some((t, i) => !Number.isSafeInteger(t) || (i > 0 && t <= ticks[i - 1])))
      editorFailure("QA_FAILED", "原片帧时间戳不完整或未递增");
    return { timescale: timeBase.den, ticks };
  }

  async timing(asset: Asset, file: string, offset: number, range?: FrameRange, signal?: AbortSignal) {
    const timeBase = asset.info.timeBase;
    if (!timeBase || !asset.info.video) editorFailure("INVALID_ARGUMENT", "素材缺少视频时基");
    const hash = asset.source.sha256;
    const { frames, first } = await this.ensure(hash, file, signal);
    const { start, end } = range ?? { start: 0, end: frames };
    const from = start + offset;
    if (end > frames || from >= end) editorFailure("INVALID_ARGUMENT", "查询超出解码帧范围");
    const to = Math.min(end, from + 64);
    const entries = [];
    for (const [frame, [pts, durationTicks, keyframe, type]] of this.entries(hash, from, to)) {
      const seconds = pts === null || first === null ? null : (pts - first) * timeBase.num / timeBase.den;
      entries.push({ frame, pts, durationTicks, keyframe, type, seconds });
    }
    return { details: { timeBase, frames, firstPts: first, entries, next: to < end ? to - start : null } };
  }

  drain() { return this.serial.drain(); }
}
