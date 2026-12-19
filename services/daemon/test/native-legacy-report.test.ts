/**
 * P7: the migration report for a legacy project.
 *
 * The plan requires the report to be produced on a copy, to list missing
 * media, unknown effects, time precision and non-portable references object by
 * object, and to leave the original directory untouched.
 *
 * The fixture is a real document the legacy engine wrote, so a project the
 * report calls exact is one the native chain can actually reproduce.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "@ave/cas";
import { analyseLegacy } from "../src/native/legacy-report.js";

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-report-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const fixture = new Uint8Array(readFileSync(new URL("./fixtures/legacy-retimed.fcproj", import.meta.url)));
/** The real document, so a test can change exactly one thing about it. */
const real = () => JSON.parse(new TextDecoder().decode(fixture)) as Record<string, any>;
const sequenceOf = (document: Record<string, any>) =>
  Object.values<any>(document.project.items).find(item => item?.kind?.Sequence).kind.Sequence;
const mediaOf = (document: Record<string, any>) =>
  Object.values<any>(document.project.items).find(item => item?.kind?.Media).kind.Media;
const bytesOf = (document: unknown) => new TextEncoder().encode(JSON.stringify(document));
const reportOf = (document: unknown) => {
  const bytes = bytesOf(document);
  return analyseLegacy(bytes, sha256Bytes(bytes));
};

async function write(document: unknown): Promise<{ file: string; bytes: Uint8Array }> {
  const file = join(root, "project.fcproj");
  const bytes = Buffer.from(JSON.stringify(document), "utf8");
  await writeFile(file, bytes);
  return { file, bytes };
}

describe("a report leaves the project alone", () => {
  it("does not change the file it analyses", async () => {
    const { file, bytes } = await write(real());
    const before = await readFile(file);
    analyseLegacy(bytes, sha256Bytes(bytes));
    expect(await readFile(file)).toEqual(before);
  });

  it("records the hash of what it read", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    expect(report.sourceSha256).toBe(sha256Bytes(fixture));
    expect(report.schemaVersion).toBe(19);
    expect(report.generator).toBe("FilmCraft 0.21.1");
  });
});

describe("the real fixture is carried exactly", () => {
  it("reports nothing unsupported", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    expect(report.counts.unsupported).toBe(0);
    expect(report.entries.filter(entry => entry.category === "unsupported")).toEqual([]);
  });

  it("maps every clip exactly", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    const clips = report.entries.filter(entry => entry.kind === "clip");
    expect(clips).toHaveLength(4);
    expect(clips.every(entry => entry.category === "exact")).toBe(true);
  });

  it("carries a marker at its program position", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    const markers = report.entries.filter(entry => entry.subject.includes("标记"));
    expect(markers).toHaveLength(1);
    expect(markers[0]!.category).toBe("exact");
  });

  it("names media that has to be re-registered by hash", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    const media = report.entries.filter(entry => entry.kind === "media");
    expect(media).toHaveLength(1);
    expect(media[0]!.category).toBe("needs_choice");
    // A decision is stated, not left to the reader.
    expect(media[0]!.decision).toContain("哈希");
  });

  it("always reports time precision as needing a check", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    const precision = report.entries.find(entry => entry.kind === "precision");
    expect(precision!.category).toBe("needs_choice");
    expect(precision!.decision).toContain("总帧数");
  });
});

describe("a report names what the native chain would lose", () => {
  it("reports a transition the native model cannot represent", () => {
    const document = real();
    sequenceOf(document).video_tracks[0].transitions = [{ effect: "dissolve" }];
    const transitions = reportOf(document).entries.filter(entry => entry.kind === "transition");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.category).toBe("unsupported");
    expect(transitions[0]!.reason).toContain("尚未实现");
  });

  it("reports an effect whose value is not the default", () => {
    const document = real();
    const clip = sequenceOf(document).video_tracks[0].items[0];
    clip.effects.find((e: any) => e.effect === "opacity").params.opacity.value = { Float: 50 };
    const effects = reportOf(document).entries.filter(entry => entry.kind === "effect");
    expect(effects).toHaveLength(1);
    expect(effects[0]!.category).toBe("unsupported");
    expect(effects[0]!.reason).toContain("opacity");
  });

  it("reports a mask on an effect", () => {
    const document = real();
    const clip = sequenceOf(document).video_tracks[0].items[0];
    clip.effects.find((e: any) => e.effect === "opacity").masks = [{ name: "Mask (1)" }];
    const effects = reportOf(document).entries.filter(entry => entry.kind === "effect");
    expect(effects).toHaveLength(1);
    expect(effects[0]!.reason).toContain("蒙版");
  });

  it("reports a keyframed parameter", () => {
    const document = real();
    const clip = sequenceOf(document).video_tracks[0].items[0];
    clip.effects.find((e: any) => e.effect === "motion").params.scale.keyframes = [{ t: 0 }];
    const effects = reportOf(document).entries.filter(entry => entry.kind === "effect");
    expect(effects).toHaveLength(1);
    expect(effects[0]!.reason).toContain("关键帧");
  });

  it("reports an effect the native model has no field for", () => {
    const document = real();
    const clip = sequenceOf(document).video_tracks[0].items[0];
    clip.effects.push({ effect: "gaussian_blur", enabled: true, params: {}, masks: [] });
    const effects = reportOf(document).entries.filter(entry => entry.kind === "effect");
    expect(effects.some(entry => entry.subject.includes("gaussian_blur"))).toBe(true);
    expect(effects.every(entry => entry.category === "unsupported")).toBe(true);
  });

  it("reports a caption, because the native render draws none", () => {
    const document = real();
    sequenceOf(document).caption_tracks = [{
      id: 90, name: "C1",
      captions: [{ id: 91, text: "字幕", start: 0, duration: 10594584000 }],
    }];
    const captions = reportOf(document).entries.filter(entry => entry.kind === "caption");
    expect(captions).toHaveLength(1);
    expect(captions[0]!.category).toBe("unsupported");
    expect(captions[0]!.reason).toContain("不绘制字幕");
  });

  it("reports generated media, which has no bytes to register", () => {
    const document = real();
    const media = Object.values<any>(document.project.items).find(item => item?.kind?.Media);
    media.kind.Media.media = { Generator: { ColorMatte: { color: [1, 0, 0, 1] } } };
    const entries = reportOf(document).entries.filter(entry => entry.kind === "media");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.category).toBe("unsupported");
    expect(entries[0]!.reason).toContain("生成器");
  });

  it("reports an attached proxy, which the native chain does not keep", () => {
    const document = real();
    const media = Object.values<any>(document.project.items).find(item => item?.kind?.Media);
    media.kind.Media.proxy = { File: { path: "synth.proxy.mp4" } };
    const entries = reportOf(document).entries.filter(entry => entry.subject.includes("代理"));
    expect(entries).toHaveLength(1);
    // The export reads the original either way, so the work is unchanged and
    // this is a decision rather than a loss.
    expect(entries[0]!.category).toBe("needs_choice");
    expect(entries[0]!.reason).toContain("不保留代理");
    expect(entries[0]!.decision).toContain("成片不变");
  });

  it("reports a clip whose source is a different size from the sequence", () => {
    const document = real();
    const media = Object.values<any>(document.project.items).find(item => item?.kind?.Media);
    media.kind.Media.info.video.width = 640;
    media.kind.Media.info.video.height = 360;
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    expect(clips.every(entry => entry.category === "unsupported")).toBe(true);
    expect(clips[0]!.reason).toContain("640×360");
  });

  it("reports a track that is muted", () => {
    const document = real();
    sequenceOf(document).video_tracks[0].muted = true;
    const entries = reportOf(document).entries;
    expect(entries.some(entry => entry.subject.includes("静音") && entry.category === "unsupported")).toBe(true);
  });

  it("reports a clip that references nothing", () => {
    const document = real();
    delete sequenceOf(document).video_tracks[0].items[0].item;
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    expect(clips.some(entry => entry.reason.includes("没有引用任何素材"))).toBe(true);
  });

  it("reports a reversed clip that is also retimed", () => {
    const document = real();
    for (const clip of sequenceOf(document).video_tracks[0].items) {
      if (clip.reverse === true) clip.speed = 2;
    }
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    const reversed = clips.find(entry => entry.subject.includes("片段 10"))!;
    expect(reversed.category).toBe("unsupported");
    expect(reversed.reason).toContain("倒放且变速");
  });

  it("reports a gap the legacy engine would render as black", () => {
    const document = real();
    const sequence = sequenceOf(document);
    for (const track of [sequence.video_tracks, sequence.audio_tracks]) {
      for (const t of track) for (const c of t.items) {
        c.start += 10594584000;
        c.duration -= 10594584000;
      }
    }
    const entries = reportOf(document).entries;
    expect(entries.some(entry => entry.reason.includes("黑场"))).toBe(true);
  });

  it("reports black before the first clip, which the engine also renders", () => {
    // Measured against the engine: ten frames of leading black make its
    // sequence fifty frames long, and a native project cannot render a frame
    // nothing covers at all.
    const document = real();
    const sequence = sequenceOf(document);
    for (const track of [sequence.video_tracks, sequence.audio_tracks]) {
      for (const t of track) for (const c of t.items) c.start += 10594584000 * 10;
    }
    const entries = reportOf(document).entries;
    const gap = entries.find(entry => entry.reason.includes("黑场"));
    expect(gap, "a leading gap must be reported").toBeDefined();
    expect(gap!.category).toBe("unsupported");
    expect(gap!.subject).toContain("[0,");
  });

  it("reports a clip boundary that is not on a frame", () => {
    // Measured: a clip starting half a frame late puts its first sound half a
    // frame in and makes the sequence a frame longer.
    const document = real();
    const sequence = sequenceOf(document);
    for (const track of [sequence.video_tracks, sequence.audio_tracks]) {
      for (const t of track) for (const c of t.items) c.start += 10594584000 / 2;
    }
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    expect(clips.every(entry => entry.category === "unsupported")).toBe(true);
    expect(clips[0]!.reason).toContain("整帧");
  });

  it("reports a clip whose start alone is off a frame", () => {
    // Only the start moves, and the clip after it moves with it so nothing
    // overlaps: the two boundaries have to be judged separately.
    const document = real();
    const sequence = sequenceOf(document);
    for (const track of [sequence.video_tracks, sequence.audio_tracks]) {
      for (const t of track) for (const c of t.items) {
        if (c.id === 13 || c.id === 14) c.start += 1;
      }
    }
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    const moved = clips.find(entry => entry.subject.endsWith("片段 13"))!;
    expect(moved.category).toBe("unsupported");
    expect(moved.reason).toContain("起点不在整帧上");
    // The clip that did not move is still exact.
    expect(clips.find(entry => entry.subject.endsWith("片段 10"))!.category).toBe("exact");
  });

  it("reports a clip whose end alone is off a frame", () => {
    const document = real();
    const sequence = sequenceOf(document);
    for (const track of [sequence.video_tracks, sequence.audio_tracks]) {
      for (const t of track) for (const c of t.items) {
        if (c.id === 10 || c.id === 11) c.duration -= 1;
      }
    }
    const clips = reportOf(document).entries.filter(entry => entry.kind === "clip");
    const shortened = clips.find(entry => entry.subject.endsWith("片段 10"))!;
    expect(shortened.category).toBe("unsupported");
    expect(shortened.reason).toContain("终点不在整帧上");
  });

  it("reports two clips sharing one number", () => {
    // The engine accepts duplicate clip numbers and renders both; a native
    // project names each clip for its legacy number, so they would collide.
    const document = real();
    const sequence = sequenceOf(document);
    const media = Object.values<any>(document.project.items).find(item => item?.kind?.Media);
    media.kind.Media.info.audio_streams = [];
    const clone = JSON.parse(JSON.stringify(sequence.video_tracks[0].items[0]));
    clone.start = 105945840000 * 4;
    clone.link = null;
    sequence.video_tracks[1].items.push(clone);
    const entries = reportOf(document).entries;
    const duplicate = entries.find(entry => entry.subject.includes("片段编号"));
    expect(duplicate, "a duplicate clip number must be reported").toBeDefined();
    expect(duplicate!.category).toBe("unsupported");
  });

  it("reports a marker that cannot become a native marker", () => {
    // Each of these was measured against the engine, which keeps all of them.
    const cases: { name: string; change: (marker: Record<string, any>) => void; reason: string }[] = [
      { name: "zero length", change: m => { m.duration = 0; }, reason: "单点标记" },
      { name: "negative length", change: m => { m.duration = -10594584000; }, reason: "为负" },
      { name: "past the end", change: m => { m.start = 105945840000 * 10; }, reason: "超出成片" },
    ];
    for (const item of cases) {
      const document = real();
      item.change(sequenceOf(document).markers[0]);
      const marker = reportOf(document).entries.find(entry => entry.subject.includes("标记"));
      expect(marker, item.name).toBeDefined();
      expect(marker!.category, item.name).toBe("unsupported");
      expect(marker!.reason, item.name).toContain(item.reason);
    }
  });

  it("reports two markers sharing one number", () => {
    const document = real();
    const sequence = sequenceOf(document);
    sequence.markers.push({ ...sequence.markers[0] });
    const markers = reportOf(document).entries.filter(entry => entry.subject.includes("标记"));
    expect(markers).toHaveLength(2);
    expect(markers.every(entry => entry.category === "unsupported")).toBe(true);
    expect(markers[0]!.reason).toContain("共用编号");
  });

  it("reports a colour pipeline the native chain does not composite in", () => {
    // Measured: wide gamut and a different working space each render different
    // pixels from the same source.
    for (const change of [
      (color: Record<string, any>) => { color.wide_gamut = true; },
      (color: Record<string, any>) => { color.working = "Rec2100Pq"; },
      (color: Record<string, any>) => { color.auto_tone_map = false; },
    ]) {
      const document = real();
      change(sequenceOf(document).settings.color);
      const entry = reportOf(document).entries.find(item => item.subject.includes("色彩设置"));
      expect(entry, JSON.stringify(change)).toBeDefined();
      expect(entry!.category).toBe("unsupported");
    }
  });

  it("leaves the fixture's own colour pipeline alone", () => {
    const entries = analyseLegacy(fixture, sha256Bytes(fixture)).entries;
    expect(entries.some(entry => entry.subject.includes("色彩设置"))).toBe(false);
  });

  it("reports a start timecode and a drop-frame count as decisions, not losses", () => {
    // Measured: neither changes a pixel, but both change what an interchange
    // document calls the frames.
    const document = real();
    const sequence = sequenceOf(document);
    sequence.start_timecode = 24 * 3600;
    sequence.settings.drop_frame = true;
    const entries = reportOf(document).entries;
    const timecode = entries.find(entry => entry.subject.includes("起始时间码"));
    const drop = entries.find(entry => entry.subject.includes("丢帧时间码"));
    expect(timecode!.category).toBe("needs_choice");
    expect(drop!.category).toBe("needs_choice");
  });

  it("reports an interpretation override that changes the picture", () => {
    // Measured: overriding a source's pixel aspect ratio or its colour space
    // changed every frame the engine rendered.
    const media = () => Object.values<any>(real().project.items).find(item => item?.kind?.Media).kind.Media;
    for (const change of [
      (interpret: Record<string, any>) => { interpret.par = [2, 1]; },
      (interpret: Record<string, any>) => { interpret.color_space = { Rec2100Pq: null }; },
    ]) {
      const document = real();
      change(mediaOf(document).interpret);
      const entry = reportOf(document).entries.find(item => item.subject.includes("解释覆盖"));
      expect(entry, JSON.stringify(change)).toBeDefined();
      expect(entry!.category).toBe("unsupported");
    }
  });

  it("reports an interpretation override that changes nothing in the render", () => {
    // Measured: overriding the frame rate, the alpha handling or the audio
    // channel map changed no rendered frame and no exported sample.
    const changes = [
      (interpret: Record<string, any>) => { interpret.frame_rate = { num: 30000, den: 1001 }; },
      (interpret: Record<string, any>) => { interpret.ignore_alpha = true; },
      (interpret: Record<string, any>) => { interpret.invert_alpha = true; },
      (interpret: Record<string, any>) => { interpret.audio_channels = { format: "Mono", clips: [[0]] }; },
    ];
    for (const change of changes) {
      const document = real();
      change(mediaOf(document).interpret);
      const entry = reportOf(document).entries.find(item => item.subject.includes("解释覆盖"));
      expect(entry, JSON.stringify(change)).toBeDefined();
      expect(entry!.category, JSON.stringify(change)).toBe("needs_choice");
      expect(entry!.reason).toContain("不改变渲染结果");
    }
  });

  it("leaves the fixture's own interpretation alone", () => {
    // The fixture carries a neutral interpretation, which changes nothing.
    const entries = analyseLegacy(fixture, sha256Bytes(fixture)).entries;
    expect(entries.some(entry => entry.subject.includes("解释覆盖"))).toBe(false);
  });

  it("reports an item whose id disagrees with its key", () => {
    const document = real();
    document.project.items["9"] = { id: 42, kind: {} };
    const mismatch = reportOf(document).entries.find(entry => entry.subject.includes("item 9"));
    expect(mismatch!.category).toBe("unsupported");
    expect(mismatch!.reason).toContain("不一致");
  });
});

describe("a report is never optimistic", () => {
  it("is not lossless while anything needs a decision", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    expect(report.lossless).toBe(false);
    expect(report.counts.needsChoice).toBeGreaterThan(0);
  });

  it("counts every category", () => {
    const report = analyseLegacy(fixture, sha256Bytes(fixture));
    const total = report.counts.exact + report.counts.needsChoice + report.counts.unsupported;
    expect(total).toBe(report.entries.length);
  });

  it("refuses a document that is not a legacy project", () => {
    for (const value of [{ format: "something.else" }, "not json", { format: "filmcraft.project" }]) {
      const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");
      expect(() => analyseLegacy(bytes, sha256Bytes(bytes))).toThrow();
    }
  });
});
