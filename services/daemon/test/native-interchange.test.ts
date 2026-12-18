/**
 * P7 batch 7D: interchange documents.
 *
 * An interchange file describes a timeline another tool can open. It must
 * identify media without carrying a host path, and it must parse back as the
 * format it claims to be.
 */
import { describe, expect, it } from "vitest";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import {
  coveredFrames, verifyInterchange, writeCaptions, writeEdl, writeMarkersCsv, writeOtio,
} from "../src/native/interchange.js";

function snapshot(): Snapshot {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
      tracks: [{
        id: "main", kind: "linked-av",
        clips: [
          { id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] },
          { id: "take-2", assetId: "A", sourcePts: [100, 125], frames: [50, 75] },
        ],
      }],
    },
    constraints: [],
    annotations: [],
  });
}

describe("OTIO", () => {
  it("describes every clip with its source and output range", () => {
    const result = writeOtio(snapshot(), "交换");
    expect(result.format).toBe("otio");
    expect(result.clips).toBe(2);
    const document = JSON.parse(result.text);
    expect(document.OTIO_SCHEMA).toBe("Timeline.1");
    const track = document.tracks.children[0];
    expect(track.children).toHaveLength(2);
    // The first clip shows source [25,75) at 25 fps: one second in, two seconds long.
    expect(track.children[0].source_range.start_time.value).toBeCloseTo(1);
    expect(track.children[0].source_range.duration.value).toBeCloseTo(2);
  });

  it("identifies media by content hash, never by a host path", () => {
    const result = writeOtio(snapshot(), "交换");
    expect(result.text).not.toContain("/home/");
    expect(result.text).not.toContain("file:");
    // The reference is the content hash.
    expect(result.text).toContain("a".repeat(64));
  });

  it("passes its own verification", () => {
    const result = writeOtio(snapshot(), "交换");
    expect(() => verifyInterchange(result, 2)).not.toThrow();
  });

  it("refuses a document that does not parse back", () => {
    const result = { ...writeOtio(snapshot(), "交换"), text: "{ not json" };
    expect(() => verifyInterchange(result, 2)).toThrowError(
      expect.objectContaining({ code: "QA_FAILED" }),
    );
  });

  it("refuses a document that lost a clip", () => {
    const result = writeOtio(snapshot(), "交换");
    expect(() => verifyInterchange(result, 3)).toThrowError(
      expect.objectContaining({ code: "QA_FAILED" }),
    );
  });
});

describe("EDL", () => {
  it("writes one event per clip with four timecodes", () => {
    const result = writeEdl(snapshot(), "交换");
    expect(result.format).toBe("edl");
    expect(result.clips).toBe(2);
    expect(result.text.startsWith("TITLE: 交换")).toBe(true);
    expect(result.text).toContain("FCM: NON-DROP FRAME");
    // Two event lines, each carrying source in/out and record in/out.
    const events = result.text.split("\n").filter(line => /^\d{3}\s/.test(line));
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatch(/\d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d$/);
    }
  });

  it("records the source and record ranges the snapshot describes", () => {
    const result = writeEdl(snapshot(), "交换");
    // take-1: source frames 25 to 75 at 25 fps is 00:00:01:00 to 00:00:03:00,
    // recorded at 00:00:00:00 to 00:00:02:00.
    expect(result.text).toContain("00:00:01:00 00:00:03:00 00:00:00:00 00:00:02:00");
    // take-2: source 100 to 125 is 00:00:04:00 to 00:00:05:00, recorded at
    // 00:00:02:00 to 00:00:03:00.
    expect(result.text).toContain("00:00:04:00 00:00:05:00 00:00:02:00 00:00:03:00");
  });

  it("names the source by reel, not by a host path", () => {
    const result = writeEdl(snapshot(), "交换");
    expect(result.text).not.toContain("/home/");
    // The reel is the first eight characters of the content hash.
    expect(result.text).toContain("AAAAAAAA");
  });

  it("passes its own verification", () => {
    const result = writeEdl(snapshot(), "交换");
    expect(() => verifyInterchange(result, 2)).not.toThrow();
  });

  it("refuses a document with no valid event line", () => {
    const result = { ...writeEdl(snapshot(), "交换"), text: "TITLE: x\nFCM: NON-DROP FRAME\n" };
    expect(() => verifyInterchange(result, 2)).toThrowError(
      expect.objectContaining({ code: "QA_FAILED" }),
    );
  });
});

describe("coverage", () => {
  it("reports the frames a document covers", () => {
    expect(coveredFrames(snapshot())).toBe(75);
  });

  it("writes an empty document for a project with no clip", () => {
    const empty = parseSnapshot({
      format: "ave", schemaVersion: 1, assets: [], fonts: [],
      sequence: { id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000, tracks: [] },
      constraints: [], annotations: [],
    });
    expect(writeOtio(empty, "空").clips).toBe(0);
    expect(writeEdl(empty, "空").clips).toBe(0);
  });
});

describe("marker CSV", () => {
  function withMarkers(markers: unknown[]): Snapshot {
    return parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }] }],
      },
      constraints: [],
      annotations: [],
      markers,
    });
  }

  it("writes a header and one row per marker", () => {
    const result = writeMarkersCsv(withMarkers([
      { id: "m1", name: "换气", frames: [25, 50] },
      { id: "m2", name: "结尾", frames: [75, 100] },
    ]));
    expect(result.format).toBe("csv");
    expect(result.clips).toBe(2);
    const lines = result.text.trim().split("\n");
    expect(lines[0]).toBe("Sequence,Marker ID,Name,Start,End,Note");
    expect(lines).toHaveLength(3);
    // Frame 25 at 25 fps is one second; frame 50 is two seconds.
    expect(lines[1]).toContain("00:00:01:00");
    expect(lines[1]).toContain("00:00:02:00");
  });

  it("quotes a name that would break the row", () => {
    const result = writeMarkersCsv(withMarkers([
      { id: "m1", name: 'has, a comma', frames: [0, 10] },
    ]));
    const line = result.text.trim().split("\n")[1]!;
    expect(line).toContain('"has, a comma"');
    // The row still has the same number of fields once quoting is respected.
    expect(line.split(",").length).toBeGreaterThanOrEqual(6);
  });

  it("quotes a note that contains a quote", () => {
    const result = writeMarkersCsv(withMarkers([
      { id: "m1", name: "x", frames: [0, 10], note: 'say "hi"' },
    ]));
    expect(result.text).toContain('"say ""hi"""');
  });

  it("writes a valid header for a project with no marker", () => {
    const result = writeMarkersCsv(withMarkers([]));
    expect(result.clips).toBe(0);
    expect(result.text.trim()).toBe("Sequence,Marker ID,Name,Start,End,Note");
  });
});

describe("caption files", () => {
  function withCaptions(cues: unknown[]): Snapshot {
    return parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [{ id: "font", sha256: "b".repeat(64) }],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [
          { id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }] },
          { id: "captions", kind: "caption", cues },
        ],
      },
      constraints: [],
      annotations: [],
    });
  }

  it("writes SRT with an index and an arrow line", () => {
    const result = writeCaptions(withCaptions([
      { id: "c1", frames: [25, 50], text: "第一句", fontId: "font" },
    ]), "srt");
    expect(result.format).toBe("srt");
    expect(result.mediaType).toBe("application/x-subrip");
    expect(result.clips).toBe(1);
    const lines = result.text.trim().split("\n");
    expect(lines[0]).toBe("1");
    // Frame 25 at 25 fps is one second; frame 50 is two seconds.
    expect(lines[1]).toBe("00:00:01,000 --> 00:00:02,000");
    expect(lines[2]).toBe("第一句");
  });

  it("writes VTT with its header and a dot separator", () => {
    const result = writeCaptions(withCaptions([
      { id: "c1", frames: [25, 50], text: "第一句", fontId: "font" },
    ]), "vtt");
    expect(result.mediaType).toBe("text/vtt");
    expect(result.text.startsWith("WEBVTT")).toBe(true);
    expect(result.text).toContain("00:00:01.000 --> 00:00:02.000");
    // A VTT cue has no index line.
    expect(result.text).not.toMatch(/^\d+$/m);
  });

  it("orders cues by their start", () => {
    const result = writeCaptions(withCaptions([
      { id: "c2", frames: [75, 100], text: "第二句", fontId: "font" },
      { id: "c1", frames: [25, 50], text: "第一句", fontId: "font" },
    ]), "srt");
    expect(result.text.indexOf("第一句")).toBeLessThan(result.text.indexOf("第二句"));
  });

  it("makes times relative to a partial range", () => {
    const result = writeCaptions(withCaptions([
      { id: "c1", frames: [50, 75], text: "区间内", fontId: "font" },
    ]), "srt", [50, 100]);
    // The cue starts at the range's first frame, so its time is zero.
    expect(result.text).toContain("00:00:00,000 --> 00:00:01,000");
  });

  it("includes only the cues that touch the range", () => {
    const result = writeCaptions(withCaptions([
      { id: "c1", frames: [0, 25], text: "区间外", fontId: "font" },
      { id: "c2", frames: [50, 75], text: "区间内", fontId: "font" },
    ]), "srt", [50, 100]);
    expect(result.clips).toBe(1);
    expect(result.text).toContain("区间内");
    expect(result.text).not.toContain("区间外");
  });

  it("writes an empty file for a project with no caption", () => {
    expect(writeCaptions(withCaptions([]), "srt").clips).toBe(0);
    expect(writeCaptions(withCaptions([]), "vtt").text.trim()).toBe("WEBVTT");
  });
});
