import { describe, expect, it } from "vitest";
import type { EditPlanDraftV1 } from "@ave/contracts";
import {
  captionAssScript,
  captionStyleName,
  captionStyleNames,
  escapeAssText,
} from "../src/backends/caption-ass.js";

type Cue = EditPlanDraftV1["subtitleOperations"][number];

const cue = (
  start: string,
  duration: string,
  text: string,
  style?: Cue["style"],
): Cue => ({
  opId: `caption-${start}-${text.length}`,
  order: "1",
  trackId: "v1",
  clipId: "clip-seq-1",
  cueId: `cue-${start}`,
  range: { start: { num: start, den: "1" }, duration: { num: duration, den: "1" } },
  text,
  mode: "burn-in",
  ...(style ? { style } : {}),
});

const styleLines = (script: string) => script.split("\n").filter((line) => line.startsWith("Style: "));
const dialogueLines = (script: string) => script.split("\n").filter((line) => line.startsWith("Dialogue: "));

describe("burn-in caption ASS script", () => {
  it("declares the fixed 288-line script space that keeps text proportional at any resolution", () => {
    const script = captionAssScript([cue("0", "2", "开场白")]);
    expect(script).toContain("[Script Info]");
    expect(script).toContain("PlayResX: 384");
    expect(script).toContain("PlayResY: 288");
    expect(script).toContain("ScaledBorderAndShadow: yes");
  });

  it("draws an unstyled cue bottom-centre at the medium tier", () => {
    const script = captionAssScript([cue("0", "2", "开场白")]);
    expect(styleLines(script)).toHaveLength(1);
    const [style] = styleLines(script);
    const fields = style!.slice("Style: ".length).split(",");
    expect(fields[0]).toBe("AveBottomMedium");
    expect(fields[2]).toBe("18");
    // 2 = bottom centre in ASS numpad alignment.
    expect(fields[18]).toBe("2");
    expect(dialogueLines(script)[0]).toContain(",0:00:00.00,0:00:02.00,AveBottomMedium,,");
  });

  it("gives each anchor/size pair its own style and alignment", () => {
    const script = captionAssScript([
      cue("0", "2", "底部小字", { anchor: "bottom", size: "small" }),
      cue("2", "2", "顶部大字", { anchor: "top", size: "large" }),
    ]);
    const styles = styleLines(script);
    expect(styles).toHaveLength(2);
    const bottom = styles.find((line) => line.startsWith("Style: AveBottomSmall,"))!.split(",");
    const top = styles.find((line) => line.startsWith("Style: AveTopLarge,"))!.split(",");
    expect(bottom[2]).toBe("14");
    expect(bottom[18]).toBe("2");
    expect(top[2]).toBe("26");
    // 8 = top centre; the text hangs from the top safe area instead of the bottom one.
    expect(top[18]).toBe("8");
    expect(dialogueLines(script)[1]).toContain("顶部大字");
  });

  it("reuses one style when cues share a style, in cue order", () => {
    const script = captionAssScript([
      cue("2", "1", "第二句", { anchor: "top", size: "medium" }),
      cue("0", "2", "第一句", { anchor: "top", size: "medium" }),
    ]);
    expect(styleLines(script)).toHaveLength(1);
    // Sorted by start: the event order follows the program clock, not the plan order.
    expect(dialogueLines(script).map((line) => line.split(",")[9])).toEqual(["第一句", "第二句"]);
  });

  it("rounds centiseconds once so a cue end never reads 1.100 s", () => {
    // 1.999 s used to round its fractional part to 1000 ms-style overflow.
    const script = captionAssScript([cue("0", "1.999", "尾帧")]);
    expect(dialogueLines(script)[0]).toContain(",0:00:00.00,0:00:02.00,");
    expect(script).not.toContain(".100");
  });

  it("neutralises override blocks and escapes in cue text", () => {
    expect(escapeAssText("{\\an8}顶")).toBe("\\{\\\\an8\\}顶");
    const script = captionAssScript([cue("0", "1", "换行{测试}\\")]);
    expect(dialogueLines(script)[0]!.endsWith(",换行\\{测试\\}\\\\")).toBe(true);
  });

  it("names styles deterministically for tracing", () => {
    expect(captionStyleName({ anchor: "top", size: "large" })).toBe("AveTopLarge");
    expect(captionStyleName({ anchor: "bottom", size: "small" })).toBe("AveBottomSmall");
    expect(
      captionStyleNames([
        cue("0", "1", "a"),
        cue("1", "1", "b", { anchor: "top", size: "large" }),
        cue("2", "1", "c", { anchor: "bottom", size: "medium" }),
      ]),
    ).toEqual(["AveBottomMedium", "AveTopLarge"]);
  });
});
