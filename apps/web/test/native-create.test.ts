import { describe, expect, it } from "vitest";
import { fpsRatio, nativeCreateSettings } from "../src/native-create.js";

describe("native project creation settings", () => {
  it("converts decimal frame rates to reduced exact ratios", () => {
    expect(fpsRatio("25")).toEqual([25, 1]);
    expect(fpsRatio("29.97")).toEqual([2997, 100]);
    expect(fpsRatio("23.976")).toEqual([2997, 125]);
    expect(fpsRatio("0.5")).toEqual([1, 2]);
  });

  it("keeps requestId and assets out of the renderer settings", () => {
    expect(nativeCreateSettings({
      name: "  基准 A  ", width: "1920", height: 1080, fps: "25", audioRate: "48000",
    })).toEqual({
      name: "基准 A", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
    });
  });

  it("rejects imprecise or out-of-range settings before opening a file", () => {
    for (const fps of ["0", "-1", "25.", "0.1234567890123456", "abc"]) {
      expect(() => fpsRatio(fps)).toThrow();
    }
    const valid = { name: "A", width: 1920, height: 1080, fps: "25", audioRate: 48000 };
    expect(() => nativeCreateSettings({ ...valid, name: " " })).toThrow();
    expect(() => nativeCreateSettings({ ...valid, width: 15 })).toThrow();
    expect(() => nativeCreateSettings({ ...valid, height: 16385 })).toThrow();
    expect(() => nativeCreateSettings({ ...valid, audioRate: 768001 })).toThrow();
  });
});
