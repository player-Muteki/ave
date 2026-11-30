import { resolveCaptionStyle } from "@ave/domain";
import type { CaptionStyle, EditPlanDraftV1 } from "@ave/contracts";

/** One plan cue; burn-in and metadata cues share this shape. */
export type CaptionCue = EditPlanDraftV1["subtitleOperations"][number];

/**
 * ASS script space. libass scales every style value by the delivered frame
 * height over `PlayResY`, so a fixed script space is what makes one plan render
 * the same relative text at 180p and 1080p.
 */
const PLAY_RES_X = 384;
const PLAY_RES_Y = 288;

/** Named size tiers as a fraction of the script space (≈4.9%, 6.25%, 9%). */
const FONT_UNITS: Record<CaptionStyle["size"], number> = { small: 14, medium: 18, large: 26 };

/**
 * Text colours as ASS `&HBBGGRR` (with a zero alpha byte, i.e. opaque). FilmCraft
 * stores an sRGB quadruple; these are the tiers this profile promises exactly:
 * white (the default), yellow and black — the three a creator actually asks for
 * over a photograph or a bright background.
 */
const PRIMARY_COLOUR: Record<NonNullable<CaptionStyle["color"]>, string> = {
  white: "&H00FFFFFF",
  yellow: "&H0000FFFF",
  black: "&H00000000",
};

/**
 * Outline width in script units. FilmCraft's `CaptionStyle.outline` is pixels at
 * 1080 lines and 0 means none; the three tiers keep one outlined and one bare
 * look without letting the outline swallow the glyph (26 units is the large
 * font, so 3 is a heavy but readable edge).
 */
const OUTLINE_UNITS: Record<NonNullable<CaptionStyle["outline"]>, number> = {
  none: 0,
  thin: 1,
  thick: 3,
};

/**
 * A caption box is FilmCraft's `background_color` at its default [0,0,0,191]:
 * 75 % opaque black, which ASS spells as transparency 64 in `&HAABBGGRR`. The
 * box needs a little padding to read as a bar instead of a tight outline, so a
 * `none` edge still draws 2 units of border around it.
 */
const BOX_PADDING_UNITS = 2;
const BOX_BACK_COLOUR = "&H40000000";

/** ASS numpad alignment: 2 = bottom centre, 8 = top centre. */
const ALIGNMENT: Record<CaptionStyle["anchor"], number> = { bottom: 2, top: 8 };

/** Safe-area insets, ≈8% of the frame height on every edge. */
const MARGIN_V = Math.round(PLAY_RES_Y * 0.08);
const MARGIN_H = Math.round(PLAY_RES_X * 0.06);

function timestamp(seconds: number): string {
  // ASS carries centiseconds; round once so 1.999 s cannot become 0:00:01.100.
  const total = Math.max(0, Math.round(seconds * 100));
  const cs = total % 100;
  const s = Math.floor(total / 100) % 60;
  const m = Math.floor(total / 6000) % 60;
  const h = Math.floor(total / 360_000);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/**
 * ASS text is a control surface (`{...}` opens an override block, `\` starts an
 * escape), so cue text is neutralised before it reaches the renderer: a caption
 * that says `{bold}` must draw those glyphs, not switch styles.
 */
export function escapeAssText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}");
}

/**
 * Style name for one drawing style, e.g. `AveBottomMedium`. The default colour
 * and outline add nothing to the name, so a script written before these knobs
 * existed keeps the same style names (and the same bytes).
 */
export function captionStyleName(style: CaptionStyle): string {
  const size = style.size[0]!.toUpperCase() + style.size.slice(1);
  const anchor = style.anchor === "top" ? "Top" : "Bottom";
  const colour = style.color && style.color !== "white"
    ? style.color[0]!.toUpperCase() + style.color.slice(1)
    : "";
  const outline = style.outline && style.outline !== "thin"
    ? style.outline[0]!.toUpperCase() + style.outline.slice(1)
    : "";
  const box = style.background === "box" ? "Box" : "";
  return `Ave${anchor}${size}${colour}${outline}${box}`;
}

/**
 * Render the burn-in cues of a plan as an ASS script with one style per
 * (anchor, size) pair. Generating the script ourselves — instead of feeding SRT
 * to `force_style` — is what lets each cue carry its own placement and size,
 * because `force_style` is per filter instance, not per event.
 */
export function captionAssScript(cues: readonly CaptionCue[]): string {
  const sorted = cues.slice().sort((a, b) =>
    BigInt(a.range.start.num) * BigInt(b.range.start.den) <
    BigInt(b.range.start.num) * BigInt(a.range.start.den)
      ? -1
      : 1,
  );

  const styles = new Map<string, CaptionStyle>();
  for (const cue of sorted) {
    const style = resolveCaptionStyle(cue);
    styles.set(captionStyleName(style), style);
  }

  const lines = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${PLAY_RES_X}`,
    `PlayResY: ${PLAY_RES_Y}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // White text with a hairline black outline over a half-transparent black box,
    // matching the look the SRT + force_style path produced before styles existed.
    ...[...styles].map(([name, style]) => {
      // BorderStyle 1 outlines the glyphs, BorderStyle 3 fills a box behind them;
      // a box takes the box padding as its outline width (a `no edge` caption still
      // needs a readable bar), while an outlined cue keeps the authored tier.
      const boxed = style.background === "box";
      const border = boxed
        ? Math.max(BOX_PADDING_UNITS, OUTLINE_UNITS[style.outline ?? "thin"])
        : OUTLINE_UNITS[style.outline ?? "thin"];
      return `Style: ${name},Arial,${FONT_UNITS[style.size]},${PRIMARY_COLOUR[style.color ?? "white"]},&H00FFFFFF,&H00000000,${boxed ? BOX_BACK_COLOUR : "&H80000000"},0,0,0,0,100,100,0,0,${boxed ? 3 : 1},${border},0,${ALIGNMENT[style.anchor]},${MARGIN_H},${MARGIN_H},${MARGIN_V},1`;
    }),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  for (const cue of sorted) {
    const start = Number(cue.range.start.num) / Number(cue.range.start.den);
    const duration = Number(cue.range.duration.num) / Number(cue.range.duration.den);
    const name = captionStyleName(resolveCaptionStyle(cue));
    lines.push(
      `Dialogue: 0,${timestamp(start)},${timestamp(start + duration)},${name},,0,0,0,,${escapeAssText(cue.text.trim())}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Convenience for the renderer trace: the style pairs this plan actually uses. */
export function captionStyleNames(cues: readonly CaptionCue[]): string[] {
  return [...new Set(cues.map((cue) => captionStyleName(resolveCaptionStyle(cue))))];
}
