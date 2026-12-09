import { describe, expect, it } from "vitest";
import { compilePixelProgram, EditPlanDraftV1Schema, PixelProgramSchema } from "../src/index.js";

const rgb = { red: "r", green: "g", blue: "b" };
const range = { start: { num: "1", den: "1" }, duration: { num: "2", den: "1" } };

describe("pixel program contract", () => {
  it("accepts existing video segments and scopes an optional RGB program to video trims", () => {
    const clip = {
      opId: "op", clipId: "clip", trackId: "v1", order: "1", sourceRange: range, recordRange: range,
      source: { assetId: "asset", assetContentHash: "0".repeat(64), streamUid: "stream", probeRevision: "1" },
    };
    const pixelProgram = { ...rgb, activeRange: range };
    const { trimOperations, audioOperations, transformOperations } = EditPlanDraftV1Schema.shape;
    expect(trimOperations.parse([clip, { ...clip, pixelProgram }])).toEqual([clip, { ...clip, pixelProgram }]);
    const audio = { ...clip, gainMilli: "1000", mute: false };
    expect(audioOperations.safeParse([audio]).success).toBe(true);
    expect(audioOperations.safeParse([{ ...audio, pixelProgram }]).success).toBe(false);
    const transform = { ...clip, rotationDegrees: "0", crop: { x: "0", y: "0", width: "4", height: "4" },
      scale: { width: "4", height: "4" } };
    expect(transformOperations.safeParse([transform]).success).toBe(true);
    expect(transformOperations.safeParse([{ ...transform, pixelProgram }]).success).toBe(false);
  });

  it("compiles nested composition with normal operator precedence, source samples and absolute track time", () => {
    const program = { red: "mix(r, sampleR(1-x, y), sin(t))", green: "1 + 2 * 3", blue: "-(1 + .5)" };
    expect(PixelProgramSchema.parse(program)).toEqual(program);
    const compiled = compilePixelProgram(program, 12.5);
    expect(compiled.green).toContain("(1+(2*3))");
    expect(compiled.blue).toContain("(-(1+0.5))");
    expect(compiled.red).toContain("lerp((r(X,Y)/255)");
    expect(compiled.red).toContain("sin((T+12.5))");
    expect(compiled.red.match(/r\(/g)).toHaveLength(2);
    expect(() => compilePixelProgram(program, Number.POSITIVE_INFINITY)).toThrow();
  });

  it("rejects unknown symbols, wrong arities, unbounded expressions and unparsed suffixes at both entry points", () => {
    for (const red of [
      "r;g", "sin(t", "x(y)", "t 2", "min(1)", "if(x,1,2,3)", "import(x)", "constructor", "toString(r)",
      "st(0,r)", "sampleR('file',0)", "r[g]", "x^3", "Infinity", " ", "1".repeat(400),
      "(".repeat(24) + "x" + ")".repeat(24), Array(60).fill("r").join("+"), "x".repeat(513),
      "sampleR(".repeat(16) + "x" + ",y)".repeat(16),
    ]) {
      const program = { ...rgb, red };
      expect(PixelProgramSchema.safeParse(program).success, red).toBe(false);
      expect(() => compilePixelProgram(program, 0), red).toThrow();
    }
  });
});
