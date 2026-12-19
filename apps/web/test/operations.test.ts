/**
 * The pure pieces of the sidebar's caption gesture: turning a pointer drag or
 * a key press into whole-frame operations on the real cue id.
 */
import { describe, expect, it } from "vitest";
import { captionMoveGesture, clampedCaptionMove, dragFrameDelta } from "../src/cut/operations.js";

describe("captionMoveGesture", () => {
  it("carries the real cue id, the frames and a matching local preview", () => {
    const gesture = captionMoveGesture("cue-a", 25, 50);
    expect(gesture.kind).toBe("caption.move");
    expect(gesture.id).toBe("cue-a");
    expect(gesture.operations).toEqual([{ op: "caption.move", cueId: "cue-a", frames: [25, 50] }]);
    expect(gesture.preview).toEqual({ start: 25, end: 50 });
  });

  it("rejects an empty or inverted interval before anything is sent", () => {
    expect(() => captionMoveGesture("cue-a", 50, 50)).toThrow();
    expect(() => captionMoveGesture("cue-a", 60, 50)).toThrow();
    expect(() => captionMoveGesture("cue-a", -1, 50)).toThrow();
  });
});

describe("clampedCaptionMove", () => {
  it("moves by whole frames and keeps the length", () => {
    expect(clampedCaptionMove([25, 50], 5, 75)).toEqual([30, 55]);
    expect(clampedCaptionMove([25, 50], -5, 75)).toEqual([20, 45]);
  });

  it("stops at the timeline edges instead of inverting or leaving it", () => {
    expect(clampedCaptionMove([0, 25], -10, 75)).toEqual([0, 25]);
    expect(clampedCaptionMove([50, 75], 10, 75)).toEqual([50, 75]);
    expect(clampedCaptionMove([0, 25], 1000, 75)).toEqual([50, 75]);
  });

  it("handles a cue longer than the ruler without going negative", () => {
    expect(clampedCaptionMove([0, 100], 5, 75)).toEqual([0, 100]);
  });
});

describe("dragFrameDelta", () => {
  it("converts pixels to whole frames against the track width", () => {
    // A 75-frame ruler 300px wide: 40px is exactly 10 frames.
    expect(dragFrameDelta(40, 300, 75)).toBe(10);
    expect(dragFrameDelta(-40, 300, 75)).toBe(-10);
    expect(dragFrameDelta(4, 300, 75)).toBe(1);
  });

  it("returns no movement for a degenerate track", () => {
    expect(dragFrameDelta(40, 0, 75)).toBe(0);
    expect(dragFrameDelta(Number.NaN, 300, 75)).toBe(0);
  });
});
