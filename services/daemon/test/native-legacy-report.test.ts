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
