import { describe, expect, it } from "vitest";
import { captionClock, captionFileText, deliveredCue, rationalSeconds } from "../src/caption-text.js";

const range = (start: string, duration: string) => ({
  range: { start: { num: start, den: "1" }, duration: { num: duration, den: "1" } },
});

describe("@ave/daemon caption text", () => {
  it("writes SRT with numbered cues and comma milliseconds", () => {
    const text = captionFileText(
      [
        { startSeconds: 0, endSeconds: 1.6, text: "开场白" },
        { startSeconds: 1.6, endSeconds: 3.2, text: "第二句" },
      ],
      "srt",
    );
    expect(text).toBe(
      "1\n00:00:00,000 --> 00:00:01,600\n开场白\n\n2\n00:00:01,600 --> 00:00:03,200\n第二句\n",
    );
  });

  it("writes WebVTT with a header, no cue numbers and dot milliseconds", () => {
    const text = captionFileText([{ startSeconds: 1.5, endSeconds: 2, text: "一句" }], "vtt");
    expect(text.startsWith("WEBVTT\n\n")).toBe(true);
    expect(text).toBe("WEBVTT\n\n00:00:01.500 --> 00:00:02.000\n一句\n");
    expect(text).not.toContain("1\n00:00:01.500");
  });

  it("rounds the whole instant once, so a cue never emits a 1000 ms field", () => {
    // 1.9996 s must become 00:00:02,000 instead of 00:00:01,1000.
    expect(captionClock(1.9996, ",")).toBe("00:00:02,000");
    expect(captionClock(0.0004, ",")).toBe("00:00:00,000");
    expect(captionClock(3661.5, ".")).toBe("01:01:01.500");
    // A negative instant clamps to zero instead of rendering "-1:-1:-1".
    expect(captionClock(-3, ",")).toBe("00:00:00,000");
  });

  it("keeps authored line breaks, drops empty lines and sorts by start", () => {
    const text = captionFileText(
      [
        { startSeconds: 2, endSeconds: 3, text: "后说" },
        { startSeconds: 0, endSeconds: 1, text: "  第一行 \r\n\r\n  第二行  " },
        { startSeconds: 1, endSeconds: 1.5, text: "   " },
      ],
      "srt",
    );
    expect(text).toBe(
      "1\n00:00:00,000 --> 00:00:01,000\n第一行\n第二行\n\n2\n00:00:02,000 --> 00:00:03,000\n后说\n",
    );
  });

  it("rebases and crops a cue to the delivered slice", () => {
    // The slice starts at 1 s: a cue before it loses its head, one after it is cut,
    // and one entirely outside the slice disappears.
    expect(deliveredCue(range("0", "2"), { num: "1", den: "1" }, { num: "1", den: "1" })?.range).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "1", den: "1" },
    });
    expect(deliveredCue(range("1", "5"), { num: "1", den: "1" }, { num: "2", den: "1" })?.range).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "2", den: "1" },
    });
    expect(
      deliveredCue(range("0", "1"), { num: "1", den: "1" }, { num: "1", den: "1" }),
    ).toBeNull();
    expect(rationalSeconds({ num: "9", den: "4" })).toBe(2.25);
  });
});
