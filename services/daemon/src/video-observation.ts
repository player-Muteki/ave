import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ContentAddressedStore } from "@ave/cas";
import {
  VIDEO_OBSERVATION_MAX_FRAMES, editorFailure, type Rational, type SourceAsset,
  type TimeRange, type VideoObservationRequest,
} from "@ave/contracts";
import {
  probeStartTime, rationalAdd, rationalCompare, rationalEquals, rationalSub, reduceRational,
  type FrameIndex,
} from "@ave/domain";
import { AvePyWorker } from "./py-worker.js";

const execute = promisify(execFile);
const cursorKey = randomBytes(32);
const zero = { num: "0", den: "1" };

interface ObservationInput {
  cas: ContentAddressedStore;
  ffmpeg: string;
  asset: SourceAsset;
  observation: VideoObservationRequest;
  /** Server-owned planning-run identity. */
  binding: string;
  allowedRange?: TimeRange;
  workerDir?: string;
  signal?: AbortSignal;
}

interface ObservedFrame {
  frame: number;
  pts: string;
  sourceTime: Rational;
  /** One-based position in the delivered image, in row-major order. */
  tile: number;
  /** One-based source sampling bin, including bins that produced no image. */
  sampleBin?: number;
}

function pageCursor(binding: string, ordinal: number) {
  const mac = createHmac("sha256", cursorKey).update(binding).update(":" + ordinal).digest("hex");
  return ordinal + "." + mac;
}

function readCursor(cursor: string, binding: string) {
  const match = /^(0|[1-9]\d{0,9})\.[a-f0-9]{64}$/.exec(cursor);
  if (!match) editorFailure("INVALID_ARGUMENT", "Invalid observation cursor");
  const ordinal = Number(match[1]);
  if (!timingSafeEqual(Buffer.from(cursor), Buffer.from(pageCursor(binding, ordinal)))) {
    editorFailure("INVALID_ARGUMENT", "Observation cursor belongs to another range or run");
  }
  return ordinal;
}

const endOf = (range: TimeRange) => rationalAdd(range.start, range.duration);

function chooseFrames(
  ticks: bigint[], clock: Rational, origin: Rational, range: TimeRange,
  observation: VideoObservationRequest, binding: string,
) {
  const limit = observation.maxFrames ?? VIDEO_OBSERVATION_MAX_FRAMES;
  const frames: ObservedFrame[] = [];
  const emptyBins: number[] = [];
  let nextCursor: string | undefined;
  function sourceTime(ordinal: number) {
    return rationalSub(reduceRational(ticks[ordinal]! * BigInt(clock.num), BigInt(clock.den)), origin);
  }
  function lowerBound(time: Rational) {
    const absolute = rationalAdd(time, origin);
    const numerator = BigInt(absolute.num) * BigInt(clock.den);
    const denominator = BigInt(absolute.den) * BigInt(clock.num);
    let left = 0;
    let right = ticks.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (ticks[mid]! * denominator < numerator) left = mid + 1;
      else right = mid;
    }
    return left;
  }
  function add(frame: number, sampleBin?: number) {
    frames.push({ frame, pts: String(ticks[frame]), sourceTime: sourceTime(frame), tile: frames.length + 1, sampleBin });
  }
  if (observation.mode === "inspect") {
    const first = lowerBound(range.start);
    const stop = lowerBound(endOf(range));
    const start = observation.cursor ? readCursor(observation.cursor, binding) : first;
    for (let i = start; i < Math.min(start + limit, stop); i++) add(i);
    if (start + limit < stop) nextCursor = pageCursor(binding, start + limit);
  } else {
    const position = (part: number) => rationalAdd(range.start, reduceRational(
      BigInt(range.duration.num) * BigInt(part), BigInt(range.duration.den) * BigInt(limit * 2),
    ));
    for (let bin = 0; bin < limit; bin++) {
      const first = lowerBound(position(bin * 2));
      const stop = lowerBound(position(bin * 2 + 2));
      if (first === stop) {
        emptyBins.push(bin + 1);
        continue;
      }
      const center = position(bin * 2 + 1);
      const after = lowerBound(center);
      let closest = Math.max(first, Math.min(after, stop - 1));
      if (after > first && after < stop &&
          rationalCompare(rationalSub(center, sourceTime(after - 1)), rationalSub(sourceTime(after), center)) <= 0) {
        closest = after - 1;
      }
      add(closest, bin + 1);
    }
  }
  return { frames, emptyBins, nextCursor };
}

async function renderSheet(
  input: ObservationInput, streamIndex: number, clock: Rational, frames: ObservedFrame[],
  columns: number, rows: number,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "ave-observe-"));
  try {
    // A single decode, even for non-adjacent samples. Check each decoded PTS before releasing pixels.
    const select = frames.map(f => `eq(n\\,${f.frame})`).join("+");
    const size = frames.length === 1 ? 640 : 384;
    // JPEG viewers render square pixels. Fit the displayed picture (including
    // input SAR), then round the native display height and width independently.
    const displayAspect = "if(gt(dar,0),dar,iw/ih)";
    const fitHeight = `min(ih,min(${size},${size}/${displayAspect}))`;
    const filters = [
      "select=" + select,
      `settb=${clock.num}/${clock.den}`,
      "showinfo",
      `scale=w='max(1,round(${fitHeight}*${displayAspect}))':h='max(1,round(${fitHeight}))'`,
      "setsar=1",
      `tile=${columns}x${rows}:nb_frames=${frames.length}:padding=2:color=black`,
    ];
    const { stdout, stderr } = await execute(input.ffmpeg, [
      "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-xerror", "-copyts",
      "-filter_threads", "1", "-i", input.cas.pathFor(input.asset.original),
      "-map", "0:" + streamIndex, "-vf", filters.join(","),
      "-frames:v", "1", "-threads:v", "1", "-c:v", "mjpeg", "-q:v", "5",
      "-f", "image2pipe", "pipe:1",
    ], { cwd: directory, shell: false, signal: input.signal, timeout: 90_000, killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024, encoding: "buffer", windowsHide: true }).catch(() =>
      editorFailure(input.signal?.aborted ? "CANCELLED" : "WORKER_FAILED", "Video observation decode failed"));
    const observed = Array.from(stderr.toString().matchAll(/\[Parsed_showinfo_\d+ [^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/g), match => match[1]);
    if (observed.length !== frames.length || frames.some((f, i) => observed[i] !== f.pts)) {
      editorFailure("QA_FAILED", "Decoded observation frames differ from the source index");
    }
    if (stdout.length < 4 || stdout.readUInt16BE(0) !== 0xffd8 || stdout.readUInt16BE(stdout.length - 2) !== 0xffd9) {
      editorFailure("QA_FAILED", "Invalid JPEG observation");
    }
    if (frames.length > 1) {
      await Promise.all([
        writeFile(path.join(directory, "frames.jpg"), stdout),
        writeFile(path.join(directory, "layout.json"), JSON.stringify({ frames, columns, rows, padding: 2 })),
      ]);
      try {
        const worker = new AvePyWorker({ workerDir: input.workerDir });
        await worker.labelObservation(directory, input.signal ?? new AbortController().signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "CAPABILITY_UNAVAILABLE" && code !== "ENOENT") throw error;
        // Lean distributions may omit the optional Python runtime or Pillow.
        return { image: stdout, labelsPrinted: false };
      }
      const image = await readFile(path.join(directory, "labeled.jpg"));
      if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9)
        editorFailure("QA_FAILED", "Invalid labeled observation JPEG");
      if (image.length <= 1024 * 1024) return { image, labelsPrinted: true };
      // The original sheet already passed the image budget and PTS checks.
    }
    return { image: stdout, labelsPrinted: false };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function observeVideo(input: ObservationInput) {
  const { cas, asset, observation, allowedRange } = input;
  const stream = asset.streams.find(s => s.streamUid === observation.streamUid && s.kind === "video" && !s.disposition.attached_pic);
  if (!stream || !stream.width || !stream.height || BigInt(stream.timeBase.num) <= 0n) {
    editorFailure("CAPABILITY_UNAVAILABLE", "No timed video with the requested stream identity");
  }
  if (allowedRange && observation.sourceRange &&
      (rationalCompare(observation.sourceRange.start, allowedRange.start) < 0 ||
       rationalCompare(endOf(observation.sourceRange), endOf(allowedRange)) > 0)) {
    editorFailure("PERMISSION_DENIED", "Observation exceeds the allowed source range");
  }
  const [index, probe] = await Promise.all([
    cas.readJson<FrameIndex>(asset.presentationIndex),
    cas.readJson<{format?: { start_time?: string }}>(asset.probe),
  ]);
  const origin = probeStartTime(probe.format?.start_time);
  if (!origin || index.schemaVersion !== "video.presentation-index/v2" || !Array.isArray(index.frames)) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Source playback origin and v2 display index are required");
  }
  const clock = stream.timeBase;
  const indexedStream = index.streams?.find(s => s.streamUid === stream.streamUid);
  if (index.sourceSha256 !== asset.original.sha256 || indexedStream?.streamIndex !== stream.streamIndex ||
      !rationalEquals(indexedStream.timeBase, clock)) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "Observation index does not match the source stream");
  }
  const ticks: bigint[] = [];
  let lastDuration: string | undefined;
  for (const row of index.frames) {
    if (row.stream_index !== stream.streamIndex || row.media_type !== "video") continue;
    if (typeof row.pts !== "string" || !/^-?\d+$/.test(row.pts)) editorFailure("QA_FAILED", "Missing frame PTS");
    const pts = BigInt(row.pts);
    if (ticks.length && pts < ticks[ticks.length - 1]!) editorFailure("QA_FAILED", "Display times are out of order");
    ticks.push(pts);
    lastDuration = row.duration ?? row.pkt_duration;
  }
  if (!ticks.length) editorFailure("CAPABILITY_UNAVAILABLE", "The video stream has no indexed frames");
  let sourceRange = observation.sourceRange ?? allowedRange;
  if (!sourceRange) {
    if (!lastDuration || !/^[1-9]\d*$/.test(lastDuration)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Missing end time for whole-stream overview; specify a source range");
    }
    const endTicks = ticks[ticks.length - 1]! + BigInt(lastDuration);
    sourceRange = { start: zero, duration: rationalSub(reduceRational(endTicks * BigInt(clock.num), BigInt(clock.den)), origin) };
  }
  if (rationalCompare(sourceRange.duration, zero) <= 0 || rationalCompare(sourceRange.start, zero) < 0) {
    editorFailure("INVALID_ARGUMENT", "Observation requires a positive source range");
  }
  const binding = JSON.stringify([input.binding, asset.assetId, asset.original.sha256, stream.streamUid, asset.presentationIndex.sha256,
    sourceRange.start.num, sourceRange.start.den, sourceRange.duration.num, sourceRange.duration.den]);
  const { frames, emptyBins, nextCursor } = chooseFrames(ticks, clock, origin, sourceRange, observation, binding);
  const columns = Math.ceil(Math.sqrt(frames.length));
  const rows = columns ? Math.ceil(frames.length / columns) : 0;
  const manifest = {
    assetId: asset.assetId, contentHash: asset.original.sha256, streamUid: stream.streamUid,
    sourcePresentationIndexHash: asset.presentationIndex.sha256, sourceRange, mode: observation.mode,
    timeBase: clock, inputStartTime: origin, frames, emptyBins, columns, rows, nextCursor,
  };
  if (!frames.length) return { manifest: { ...manifest, reason: "no_frame_starts_in_range" }, image: undefined };
  if (!await cas.verifyBlob(asset.original)) editorFailure("ARTIFACT_HASH_MISMATCH", "Source changed before observation");
  const { image, labelsPrinted } = await renderSheet(input, stream.streamIndex, clock, frames, columns, rows);
  return { manifest: { ...manifest, labelsPrinted, previewSha256: createHash("sha256").update(image).digest("hex") }, image };
}
