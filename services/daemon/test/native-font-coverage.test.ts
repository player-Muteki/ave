/** Direct tests for the font coverage check used before drawtext. */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { fontCoverage } from "../src/native/font-coverage.js";

const INTER = new URL("../../../apps/web/assets/fonts/Inter-Regular.ttf", import.meta.url);
const CJK_TTC = "/usr/share/fonts/truetype/arphic/uming.ttc";

describe("fontCoverage", () => {
  it("reads real Latin coverage and refuses to claim CJK glyphs Inter does not carry", async () => {
    const hasGlyph = fontCoverage(await readFile(INTER), "inter");
    expect(hasGlyph(0x41)).toBe(true); // A
    expect(hasGlyph(0x8fc7)).toBe(false); // 过
    expect(hasGlyph(0x10ffff)).toBe(false);
  });

  it("reads the first face of a real CJK collection", async () => {
    const hasGlyph = fontCoverage(await readFile(CJK_TTC), "uming");
    expect(hasGlyph(0x8fc7)).toBe(true); // 过
    expect(hasGlyph(0x6865)).toBe(true); // 桥
    expect(hasGlyph(0x10ffff)).toBe(false);
  });

  it("rejects malformed font bytes as invalid, not as a font with missing glyphs", () => {
    expect(() => fontCoverage(Buffer.from([0, 1, 2, 3]), "broken"))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("reports a font with no supported Unicode cmap as unavailable", () => {
    const empty = Buffer.alloc(12);
    empty.writeUInt32BE(0x00010000, 0);
    empty.writeUInt16BE(0, 4); // numTables = 0
    expect(() => fontCoverage(empty, "empty"))
      .toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
  });
});
