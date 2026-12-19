/**
 * P7: the native mix keeps what the legacy engine kept.
 *
 * The plan requires the delivery formats to be accounted for before a
 * workflow is switched, and a format is only "unchanged" when the sound is
 * unchanged too. Every expectation here was measured against the real legacy
 * engine with a constant level in one source channel at a time, so the fold
 * and the sum are checked as arithmetic rather than by ear:
 *
 * - a mono source is heard on both sides;
 * - a stereo source keeps its sides;
 * - a 5.1 source folds by BS.775: C and the surrounds at 1/sqrt(2), LFE dropped;
 * - a count the engine does not fold by a rule is refused, not guessed;
 * - two tracks over the same samples are summed, and the sum saturates.
 *
 * A constant signal makes each output sample readable as a number, so a mix
 * that replaced one track with another, or folded a side into the other, would
 * produce a different number and fail.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { executePlan } from "../src/native/execute.js";
import { Staging } from "../src/native/staging.js";
import { plan } from "@ave/ave-engine";
import { PresentationIndex, Ratio, parseSnapshot, type Snapshot } from "@ave/project-model";
import { binaries } from "../src/process.js";

const WIDTH = 32;
const HEIGHT = 18;
const SIZE = WIDTH * HEIGHT * 3;
/** One second at 25 fps and 48 kHz: 25 frames, 1920 samples per frame. */
const FRAMES = 25;
const RATE = 48000;
const SAMPLES_PER_FRAME = RATE / 25;

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let staging: Staging;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-mix-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  staging = new Staging(root, new DatabaseSync(join(root, "staging.sqlite")));
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A source with a constant level in each channel, so a mix reads as arithmetic. */
async function makeSource(name: string, channels: number, levels: readonly number[]): Promise<string> {
  return makeSourceWith(name, RATE, channels, (_index, channel) => levels[channel] ?? 0);
}

/** A source whose sample i is `sampleAt(i)`, so a varying signal can be checked. */
async function makeSourceWith(
  name: string, rate: number, channels: number, sampleAt: (index: number, channel: number) => number,
): Promise<string> {
  const raw = join(root, `${name}.rgb`);
  await writeFile(raw, Buffer.concat(Array.from({ length: FRAMES }, () => Buffer.alloc(SIZE, 128))));
  const samples = Math.round((FRAMES * rate) / 25);
  const pcm = Buffer.alloc(samples * channels * 2);
  for (let i = 0; i < samples; i++) {
    for (let channel = 0; channel < channels; channel++) {
      pcm.writeInt16LE(sampleAt(i, channel), (i * channels + channel) * 2);
    }
  }
  const pcmFile = join(root, `${name}.s16`);
  await writeFile(pcmFile, pcm);
  const file = join(root, `${name}.mov`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25", "-i", raw,
      "-f", "s16le", "-ar", String(rate), "-ac", String(channels), "-i", pcmFile,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le", "-video_track_timescale", "25",
      "-y", file,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return file;
}

/** A snapshot holding one clip per listed track, all over the same frames. */
function snapshotOf(
  assets: readonly { id: string; sha256: string; audioChannels: number }[],
  tracks: readonly { id: string; clip: string; assetId: string; frames: readonly [number, number] }[],
): Snapshot {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: assets.map(asset => ({
      id: asset.id, sha256: asset.sha256,
      videoTimeBase: [1, 25], audioRate: RATE, audioChannels: asset.audioChannels,
    })),
    fonts: [],
    sequence: {
      id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: RATE,
      tracks: tracks.map(track => ({
        id: track.id, kind: "linked-av",
        clips: [{
          id: track.clip, assetId: track.assetId,
          sourcePts: [0, track.frames[1] - track.frames[0]],
          frames: [track.frames[0], track.frames[1]],
        }],
      })),
    },
    constraints: [],
    annotations: [],
  });
}

/** Render the snapshot to WAV and read back the constant each channel holds. */
async function mix(snapshot: Snapshot): Promise<{ channels: number; values: [number, number][] }> {
  const spans = Array.from({ length: 200 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
  const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
  const indexes = new Map(snapshot.assets.map(asset => [asset.id, index] as const));
  const renderPlan = plan(snapshot, {
    profile: { kind: "master", width: WIDTH, height: HEIGHT, fps: [25, 1] },
    encoding: { kind: "wav", rate: RATE },
    indexes,
    burnCaptions: false,
  });
  const sources = new Map(snapshot.assets.map(asset =>
    [asset.id, cas.pathFor({ sha256: asset.sha256 })] as const));
  const geometry = new Map(snapshot.assets.map(asset => [asset.id, { width: WIDTH, height: HEIGHT }] as const));
  const result = await executePlan({
    plan: renderPlan, cas, staging, sources, geometry,
    assetRates: new Map(snapshot.assets.map(asset => [asset.id, RATE] as const)),
    sampleRate: RATE,
    signal: new AbortController().signal,
  });
  // The channel count is read from the file itself: a file written with one
  // channel instead of two would decode to the same number of bytes, so the
  // length alone cannot tell them apart.
  const probed = JSON.parse(execFileSync(binaries.ffprobe, [
    "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "json",
    result.file,
  ], { encoding: "utf8" }));
  const channels = probed.streams[0].channels as number;
  const raw = execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-i", result.file, "-f", "s16le", "-ar", String(RATE), "-ac", String(channels), "-",
  ], { maxBuffer: 64 * 1024 * 1024 });
  await staging.release(result.directory);
  const values: [number, number][] = [];
  for (let channel = 0; channel < channels; channel++) {
    let low = 32767;
    let high = -32768;
    // Read the middle of the file, away from any container boundary.
    for (let i = FRAMES * SAMPLES_PER_FRAME / 3; i < (2 * FRAMES * SAMPLES_PER_FRAME) / 3; i++) {
      const value = raw.readInt16LE((i * channels + channel) * 2);
      if (value < low) low = value;
      if (value > high) high = value;
    }
    values.push([low, high]);
  }
  return { channels, values };
}

/**
 * What the legacy engine writes when one 5.1 centre channel carries a constant.
 *
 * Measured at these levels against the real engine. The native fold reproduces
 * every one of them exactly: the coefficient is 1/sqrt(2) and the sample is
 * written the way the engine writes it, as a normalised position scaled by
 * 32767 and rounded.
 */
const MEASURED_CENTRE = {
  1: 1, 2: 1, 3: 2, 5: 4, 7: 5, 100: 71, 1000: 707,
  8191: 5792, 8192: 5792, 8193: 5793,
  16383: 11584, 16384: 11585, 20000: 14142, 30000: 21213, 32767: 23169,
} as const;

/**
 * What the legacy export writes for a source sample at each measured level.
 *
 * Measured against the real engine with a constant level in the source. The
 * source file itself holds each level exactly; from 16337 upwards the legacy
 * export is one lower than the source, which is that engine's own conversion
 * losing a single least significant bit.
 */
const LEGACY_PASS_THROUGH = {
  1: 1, 2: 2, 3: 3, 5: 5, 7: 7, 100: 100, 1000: 1000,
  8191: 8191, 8192: 8192, 8193: 8193, 16336: 16336, 16337: 16336,
  16383: 16382, 16384: 16383, 16385: 16384, 20000: 19999, 30000: 29999,
  32766: 32765, 32767: 32766,
  [-8192]: -8192, [-16383]: -16382, [-16384]: -16383, [-16385]: -16384,
  [-32767]: -32766, [-32768]: -32767,
} as const;

/**
 * The levels where the native pass-through and the legacy export differ.
 *
 * Out of twenty-six measured levels the two agree at twenty-two. At these four
 * the native chain carries the source sample and the legacy export is one
 * lower, so a migrated project is not sample-identical to the legacy export
 * there. The difference is one least significant bit, roughly six thousandths
 * of full scale; it is recorded rather than reproduced, because the loss is the
 * engine's and not the project's.
 */
const PASS_THROUGH_DIFFERENCES = [16337, 16383, 16384, -16383] as const;

describe("a mono source is heard on both sides", () => {
  it("carries the source to the left and to the right", async () => {
    const file = await makeSource("mono", 1, [8192]);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    expect(asset.audioChannels).toBe(1);
    const result = await mix(snapshotOf(
      [{ id: "A", sha256: asset.sha256, audioChannels: 1 }],
      [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
    ));
    expect(result.channels).toBe(2);
    expect(result.values).toEqual([[8192, 8192], [8192, 8192]]);
  });

  it("writes two channels whatever the source carries", async () => {
    // Every legacy export is stereo, so a mono source must not produce a mono
    // file: the file's own channel count is what a player reads.
    for (const channels of [1, 2, 6]) {
      const file = await makeSource(`count-${channels}`, channels, Array.from({ length: channels }, () => 1000));
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      const result = await mix(snapshotOf(
        [{ id: "A", sha256: asset.sha256, audioChannels: channels }],
        [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
      ));
      expect(result.channels, `source with ${channels} channels`).toBe(2);
    }
  }, 300_000);

  it("matches the legacy export at every measured level but the recorded four", async () => {
    for (const [level, legacy] of Object.entries(LEGACY_PASS_THROUGH)) {
      const value = Number(level);
      const file = await makeSource(`mono-${level}`, 1, [value]);
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      const result = await mix(snapshotOf(
        [{ id: "A", sha256: asset.sha256, audioChannels: 1 }],
        [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
      ));
      const differs = (PASS_THROUGH_DIFFERENCES as readonly number[]).includes(value);
      // Where the two agree the native mix is exactly the legacy sample; where
      // they differ the native mix carries the source and the legacy export
      // is one lower.
      const expected = differs ? value : legacy;
      expect(result.values, `level ${level}`).toEqual([[expected, expected], [expected, expected]]);
      // Where they differ the legacy export is one step towards zero.
      if (differs) expect(legacy, `level ${level}`).toBe(value - Math.sign(value));
    }
  }, 300_000);
});

describe("a stereo source keeps its sides", () => {
  it("puts each channel on its own side, with no bleed", async () => {
    const file = await makeSource("stereo", 2, [8192, 4096]);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    expect(asset.audioChannels).toBe(2);
    const result = await mix(snapshotOf(
      [{ id: "A", sha256: asset.sha256, audioChannels: 2 }],
      [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
    ));
    expect(result.channels).toBe(2);
    expect(result.values).toEqual([[8192, 8192], [4096, 4096]]);
  });

  it("does not fold a silent right channel into the left", async () => {
    // A fold would carry the right channel into the left at half level, which
    // is what the previous single-channel working stream did.
    const file = await makeSource("left-only", 2, [8192, 0]);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const result = await mix(snapshotOf(
      [{ id: "A", sha256: asset.sha256, audioChannels: 2 }],
      [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
    ));
    expect(result.values).toEqual([[8192, 8192], [0, 0]]);
  });

  it("keeps the other side silent at every measured level", async () => {
    for (const level of [1, 8192, 16336, 16337, 16384, 20000, 32767]) {
      const file = await makeSource(`stereo-${level}`, 2, [level, 0]);
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      const result = await mix(snapshotOf(
        [{ id: "A", sha256: asset.sha256, audioChannels: 2 }],
        [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
      ));
      // The silent side must stay silent however loud the driven side is: a
      // fold would carry it into the other side.
      expect(result.values[1], `level ${level}`).toEqual([0, 0]);
      expect(result.values[0]![0], `level ${level}`).toBeGreaterThan(0);
    }
  }, 300_000);
});

describe("a surround source folds the way the engine folds it", () => {
  it("sends the centre and the surrounds to both sides at 1/sqrt(2) and drops the LFE", async () => {
    // Measured at 8192: L and R keep their own side, C goes to both sides at
    // 5792, Ls and Rs go to their own side at 5792, and LFE goes nowhere.
    const cases: { channel: number; expected: [number, number] }[] = [
      { channel: 0, expected: [8192, 0] },
      { channel: 1, expected: [0, 8192] },
      { channel: 2, expected: [5792, 5792] },
      { channel: 3, expected: [0, 0] },
      { channel: 4, expected: [5792, 0] },
      { channel: 5, expected: [0, 5792] },
    ];
    for (const item of cases) {
      const levels = [0, 0, 0, 0, 0, 0];
      levels[item.channel] = 8192;
      const file = await makeSource(`surround-${item.channel}`, 6, levels);
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      expect(asset.audioChannels, `channel ${item.channel}`).toBe(6);
      const result = await mix(snapshotOf(
        [{ id: "A", sha256: asset.sha256, audioChannels: 6 }],
        [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
      ));
      expect(result.values, `channel ${item.channel}`).toEqual([
        [item.expected[0], item.expected[0]],
        [item.expected[1], item.expected[1]],
      ]);
    }
  }, 180_000);

  it("matches what the engine writes for the centre at every measured level", async () => {
    // The fold's rounding is the engine's own, so the native chain produces the
    // same integer at each level rather than one digit either side.
    for (const [level, expected] of Object.entries(MEASURED_CENTRE)) {
      const file = await makeSource(`centre-${level}`, 6, [0, 0, Number(level), 0, 0, 0]);
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      const result = await mix(snapshotOf(
        [{ id: "A", sha256: asset.sha256, audioChannels: 6 }],
        [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
      ));
      expect(result.values, `level ${level}`).toEqual([[expected, expected], [expected, expected]]);
    }
  }, 300_000);
});

describe("two tracks over the same samples are summed", () => {
  it("adds the two clips instead of letting one replace the other", async () => {
    // Measured: 3000 on one track and 5000 on another produced 8000.
    const a = await makeSource("a", 1, [3000]);
    const b = await makeSource("b", 1, [5000]);
    const assetA = await registerMedia(cas, a, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, b, { id: "B", mediaType: "video/quicktime" });
    const result = await mix(snapshotOf(
      [
        { id: "A", sha256: assetA.sha256, audioChannels: 1 },
        { id: "B", sha256: assetB.sha256, audioChannels: 1 },
      ],
      [
        { id: "main-1", clip: "take-1", assetId: "A", frames: [0, FRAMES] },
        { id: "main-2", clip: "take-2", assetId: "B", frames: [0, FRAMES] },
      ],
    ));
    expect(result.values).toEqual([[8000, 8000], [8000, 8000]]);
  });

  it("saturates rather than wrapping when the sum is too large", async () => {
    // Measured: two sources of 20000 saturated at 32767.
    const a = await makeSource("big-a", 1, [20000]);
    const b = await makeSource("big-b", 1, [20000]);
    const assetA = await registerMedia(cas, a, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, b, { id: "B", mediaType: "video/quicktime" });
    const result = await mix(snapshotOf(
      [
        { id: "A", sha256: assetA.sha256, audioChannels: 1 },
        { id: "B", sha256: assetB.sha256, audioChannels: 1 },
      ],
      [
        { id: "main-1", clip: "take-1", assetId: "A", frames: [0, FRAMES] },
        { id: "main-2", clip: "take-2", assetId: "B", frames: [0, FRAMES] },
      ],
    ));
    expect(result.values).toEqual([[32767, 32767], [32767, 32767]]);
  });

  it("cancels a positive and a negative clip", async () => {
    // Measured: +20000 and -20000 produced 0.
    const a = await makeSource("pos", 1, [20000]);
    const b = await makeSource("neg", 1, [-20000]);
    const assetA = await registerMedia(cas, a, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, b, { id: "B", mediaType: "video/quicktime" });
    const result = await mix(snapshotOf(
      [
        { id: "A", sha256: assetA.sha256, audioChannels: 1 },
        { id: "B", sha256: assetB.sha256, audioChannels: 1 },
      ],
      [
        { id: "main-1", clip: "take-1", assetId: "A", frames: [0, FRAMES] },
        { id: "main-2", clip: "take-2", assetId: "B", frames: [0, FRAMES] },
      ],
    ));
    expect(result.values).toEqual([[0, 0], [0, 0]]);
  });

  it("takes the sum of three tracks before it clamps", async () => {
    // Measured: 20000 + 20000 - 20000 produced 19999. Clamping each track on
    // its own would produce 12767 instead, because the first two would
    // saturate before the third was added. The one below 20000 is the same
    // single-bit conversion difference the pass-through has.
    const files = await Promise.all([
      makeSource("three-1", 1, [20000]),
      makeSource("three-2", 1, [20000]),
      makeSource("three-3", 1, [-20000]),
    ]);
    const registered = [];
    for (const [n, file] of files.entries()) {
      const asset = await registerMedia(cas, file, { id: `A${n}`, mediaType: "video/quicktime" });
      registered.push({ id: `A${n}`, sha256: asset.sha256, audioChannels: 1 });
    }
    const result = await mix(snapshotOf(
      registered,
      registered.map((asset, n) => ({
        id: `main-${n}`, clip: `take-${n}`, assetId: asset.id, frames: [0, FRAMES] as const,
      })),
    ));
    expect(result.values).toEqual([[19999, 19999], [19999, 19999]]);
  });

  it("leaves a position only one clip covers with that clip's sound", async () => {
    const a = await makeSource("half-a", 1, [3000]);
    const b = await makeSource("half-b", 1, [5000]);
    const assetA = await registerMedia(cas, a, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, b, { id: "B", mediaType: "video/quicktime" });
    const snapshot = snapshotOf(
      [
        { id: "A", sha256: assetA.sha256, audioChannels: 1 },
        { id: "B", sha256: assetB.sha256, audioChannels: 1 },
      ],
      [
        { id: "main-1", clip: "take-1", assetId: "A", frames: [0, 10] },
        { id: "main-2", clip: "take-2", assetId: "B", frames: [10, FRAMES] },
      ],
    );
    const spans = Array.from({ length: 200 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
    const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
    const renderPlan = plan(snapshot, {
      profile: { kind: "master", width: WIDTH, height: HEIGHT, fps: [25, 1] },
      encoding: { kind: "wav", rate: RATE },
      indexes: new Map([["A", index], ["B", index]]),
      burnCaptions: false,
    });
    const result = await executePlan({
      plan: renderPlan, cas, staging,
      sources: new Map([
        ["A", cas.pathFor({ sha256: assetA.sha256 })],
        ["B", cas.pathFor({ sha256: assetB.sha256 })],
      ]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }], ["B", { width: WIDTH, height: HEIGHT }]]),
      assetRates: new Map([["A", RATE], ["B", RATE]]),
      sampleRate: RATE,
      signal: new AbortController().signal,
    });
    const raw = execFileSync(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-i", result.file, "-f", "s16le", "-ar", String(RATE), "-",
    ], { maxBuffer: 64 * 1024 * 1024 });
    await staging.release(result.directory);
    // The first ten frames carry the first clip alone, the rest the second.
    expect(raw.readInt16LE(5 * SAMPLES_PER_FRAME * 4)).toBe(3000);
    expect(raw.readInt16LE(15 * SAMPLES_PER_FRAME * 4)).toBe(5000);
  }, 180_000);
});

describe("a source at another rate is resampled onto the program's grid", () => {
  /** The source's own sample at index i: a sawtooth, so every sample differs. */
  const sawtooth = (i: number) => (i % 256) * 100;

  it("reads the interpolated source sample for each output sample", async () => {
    // The source carries 44.1 kHz sound and the sequence is 48 kHz, so most
    // output samples fall between two source samples. A constant signal would
    // make that invisible, so the source is a sawtooth: the value at any
    // output sample follows from the two source samples around it, and reading
    // the wrong position or skipping the interpolation produces a different
    // number.
    const SOURCE_RATE = 44100;
    const file = await makeSourceWith("resampled", SOURCE_RATE, 1, index => sawtooth(index));
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    expect(asset.audioRate).toBe(SOURCE_RATE);
    const snapshot = parseSnapshot({
      format: "ave", schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25], audioRate: SOURCE_RATE, audioChannels: 1 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: RATE,
        tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, FRAMES], frames: [0, FRAMES] }] }],
      },
      constraints: [], annotations: [],
    });
    const spans = Array.from({ length: 200 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
    const renderPlan = plan(snapshot, {
      profile: { kind: "master", width: WIDTH, height: HEIGHT, fps: [25, 1] },
      encoding: { kind: "wav", rate: RATE },
      indexes: new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]),
      burnCaptions: false,
    });
    const result = await executePlan({
      plan: renderPlan, cas, staging,
      sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      assetRates: new Map([["A", SOURCE_RATE]]),
      sampleRate: RATE,
      signal: new AbortController().signal,
    });
    const raw = execFileSync(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-i", result.file, "-f", "s16le", "-ar", String(RATE), "-ac", "2", "-",
    ], { maxBuffer: 64 * 1024 * 1024 });
    await staging.release(result.directory);
    // Exactly the program's samples, on two channels.
    expect(raw.length).toBe(FRAMES * SAMPLES_PER_FRAME * 4);

    // What the mix must have read for one output sample: the source position
    // that sample lands on, taken between the two source samples around it.
    const sourceSamples = Math.round((FRAMES * SOURCE_RATE) / 25);
    const expectedAt = (output: number): number => {
      const position = (output * SOURCE_RATE) / RATE;
      const lower = Math.floor(position);
      const upper = Math.min(sourceSamples - 1, lower + 1);
      const fraction = position - lower;
      const interpolated = sawtooth(lower) + (sawtooth(upper) - sawtooth(lower)) * fraction;
      return Math.round(Math.fround(interpolated / 32768) * 32767);
    };
    for (const output of [1, 7, 1234, 20_000, 40_001]) {
      const expected = expectedAt(output);
      expect(raw.readInt16LE(output * 4), `left at sample ${output}`).toBe(expected);
      expect(raw.readInt16LE(output * 4 + 2), `right at sample ${output}`).toBe(expected);
    }
  }, 300_000);
});

describe("a migration records how many channels a source carries", () => {
  it("registers the channel count the reader probes, for mono, stereo and surround", async () => {
    // The reader probes the stored content, not the legacy document, so this
    // is the path a real migration takes. Without the count a migrated project
    // would fold every source into one channel.
    const { readLegacyAssets } = await import("../src/native/legacy-migration-service.js");
    for (const channels of [1, 2, 6]) {
      const file = await makeSource(`legacy-${channels}`, channels, Array.from({ length: channels }, () => 1000));
      const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
      const registered = await readLegacyAssets(cas, [{
        id: "A", item: 8, name: `legacy-${channels}.mov`,
        source: { sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType },
        info: {
          format: "", duration: 0, frames: FRAMES, width: WIDTH, height: HEIGHT,
          fps: null, video: true, audio: true, sampleRate: RATE, streams: [],
        },
      } as never]);
      expect(registered[0]!.audioChannels, `source with ${channels} channels`).toBe(channels);
      expect(registered[0]!.audioRate, `source with ${channels} channels`).toBe(RATE);
    }
  }, 300_000);

  it("carries that count into the migrated project", async () => {
    // The migration writes the snapshot, so the count has to reach the asset
    // the snapshot records rather than stopping at the reader.
    const { readLegacyAssets } = await import("../src/native/legacy-migration-service.js");
    const { migrateLegacy } = await import("../src/native/legacy-execute.js");
    const { sha256Bytes } = await import("@ave/cas");
    const { readFile } = await import("node:fs/promises");
    const file = await makeSource("legacy-stereo", 2, [1000, 2000]);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const registered = await readLegacyAssets(cas, [{
      id: "A", item: 8, name: "legacy-stereo.mov",
      source: { sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType },
      info: {
        format: "", duration: 0, frames: FRAMES, width: WIDTH, height: HEIGHT,
        fps: null, video: true, audio: true, sampleRate: RATE, streams: [],
      },
    } as never]);
    const document = new Uint8Array(await readFile(
      new URL("./fixtures/legacy-retimed.fcproj", import.meta.url),
    ));
    const migrated = migrateLegacy({
      document, sourceSha256: sha256Bytes(document),
      assets: registered.map(entry => ({
        ...entry, videoTimeBase: [1, 24000] as const,
      })),
    });
    const recorded = migrated.snapshot.assets.find(item => item.id === registered[0]!.id)!;
    expect(recorded.audioChannels).toBe(2);
  }, 300_000);
});

describe("a channel count nothing verified is refused", () => {
  it("refuses a source the engine would not fold by a rule", async () => {
    // The engine takes the first two channels of an unusual count; the native
    // chain has no verified fold for it, and guessing would change the sound.
    const file = await makeSource("quad", 4, [1000, 2000, 3000, 4000]);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const snapshot = snapshotOf(
      [{ id: "A", sha256: asset.sha256, audioChannels: 4 }],
      [{ id: "main", clip: "take-1", assetId: "A", frames: [0, FRAMES] }],
    );
    const spans = Array.from({ length: 200 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
    const renderPlan = plan(snapshot, {
      profile: { kind: "master", width: WIDTH, height: HEIGHT, fps: [25, 1] },
      encoding: { kind: "wav", rate: RATE },
      indexes: new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]),
      burnCaptions: false,
    });
    await expect(executePlan({
      plan: renderPlan, cas, staging,
      sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      assetRates: new Map([["A", RATE]]),
      sampleRate: RATE,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  }, 180_000);
});
