/**
 * P7 batch 7B: the migration report for a legacy project.
 *
 * The plan requires the report to be produced on a copy, to list missing
 * media, unknown effects, time precision and non-portable references object by
 * object, and to leave the original directory untouched.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function legacy(overrides: Record<string, unknown> = {}) {
  return {
    format: "filmcraft.project",
    generator: "FilmCraft 0.21.1",
    schema_version: 19,
    project: {
      items: {
        "1": { id: 1, kind: { Media: { media: { File: { path: "../media/a.mov" } } } } },
        "2": {
          id: 2,
          kind: {
            Sequence: {
              video_tracks: [{
                id: 10,
                items: [{ id: 100, item: 1 }, { id: 101, item: 1 }],
                transitions: [{ effect: "dissolve" }],
              }],
              audio_tracks: [{ id: 11, items: [{ id: 102, item: 1 }] }],
              caption_tracks: [{ captions: [{ id: 5 }] }],
            },
          },
        },
      },
      settings: { ingest: { enabled: false }, scratch: {} },
    },
    ...overrides,
  };
}

async function write(document: unknown): Promise<{ file: string; bytes: Uint8Array }> {
  const file = join(root, "project.fcproj");
  const bytes = Buffer.from(JSON.stringify(document), "utf8");
  await writeFile(file, bytes);
  return { file, bytes };
}

describe("a report leaves the project alone", () => {
  it("does not change the file it analyses", async () => {
    const { file, bytes } = await write(legacy());
    const before = await readFile(file);
    analyseLegacy(bytes, sha256Bytes(bytes));
    expect(await readFile(file)).toEqual(before);
  });

  it("records the hash of what it read", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    expect(report.sourceSha256).toBe(sha256Bytes(bytes));
    expect(report.schemaVersion).toBe(19);
    expect(report.generator).toBe("FilmCraft 0.21.1");
  });
});

describe("entries are classified object by object", () => {
  it("names media that has to be re-registered by hash", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const media = report.entries.filter(entry => entry.kind === "media");
    expect(media).toHaveLength(1);
    expect(media[0]!.category).toBe("needs_choice");
    // A decision is stated, not left to the reader.
    expect(media[0]!.decision).toContain("哈希");
  });

  it("reports a transition the native model cannot represent", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const transitions = report.entries.filter(entry => entry.kind === "transition");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.category).toBe("unsupported");
    expect(transitions[0]!.reason).toContain("尚未实现");
  });

  it("maps clips and captions exactly", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const clips = report.entries.filter(entry => entry.kind === "clip");
    expect(clips).toHaveLength(3);
    expect(clips.every(entry => entry.category === "exact")).toBe(true);
    const captions = report.entries.filter(entry => entry.kind === "caption");
    expect(captions).toHaveLength(1);
    expect(captions[0]!.category).toBe("exact");
  });

  it("always reports time precision as needing a check", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const precision = report.entries.find(entry => entry.kind === "precision");
    expect(precision!.category).toBe("needs_choice");
    expect(precision!.decision).toContain("总帧数");
  });

  it("reports a clip that references nothing", async () => {
    const document = legacy() as Record<string, any>;
    document.project.items["2"].kind.Sequence.video_tracks[0].items.push({ id: 103 });
    const { bytes } = await write(document);
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const orphan = report.entries.find(entry => entry.subject.includes("103"));
    expect(orphan!.category).toBe("unsupported");
  });

  it("reports an item whose id disagrees with its key", async () => {
    const document = legacy() as Record<string, any>;
    document.project.items["9"] = { id: 42, kind: {} };
    const { bytes } = await write(document);
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const mismatch = report.entries.find(entry => entry.subject.includes("9"));
    expect(mismatch!.category).toBe("unsupported");
    expect(mismatch!.reason).toContain("不一致");
  });
});

describe("a report is never optimistic", () => {
  it("is not lossless while anything needs a decision", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    expect(report.lossless).toBe(false);
    expect(report.counts.needsChoice).toBeGreaterThan(0);
  });

  it("counts every category", async () => {
    const { bytes } = await write(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const total = report.counts.exact + report.counts.needsChoice + report.counts.unsupported;
    expect(total).toBe(report.entries.length);
  });

  it("refuses a document that is not a legacy project", async () => {
    for (const value of [{ format: "something.else" }, "not json", { format: "filmcraft.project" }]) {
      const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");
      expect(() => analyseLegacy(bytes, sha256Bytes(bytes))).toThrow();
    }
  });
});
