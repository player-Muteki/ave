import type { EditingDocument, Rational, TimeRange } from "./v1.js";

/** Keep programme positions exact on fractional-rate sequences and across long edit histories. */
export function editingTime(numerator: bigint, denominator: bigint): Rational {
  if (denominator <= 0n) throw new RangeError("A time denominator must be positive");
  let a = numerator < 0n ? -numerator : numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  return { num: String(numerator / a), den: String(denominator / a) };
}

export function addEditingTime(left: Rational, right: Rational, sign: 1 | -1 = 1): Rational {
  return editingTime(BigInt(left.num) * BigInt(right.den) + BigInt(sign) * BigInt(right.num) * BigInt(left.den),
    BigInt(left.den) * BigInt(right.den));
}

/** EditPlan record ranges precede xfade/acrossfade. Cues and playheads use the rendered clock. */
export function editingProgramRanges(document: Pick<EditingDocument, "draft">): Map<string, TimeRange> {
  const ranges = new Map<string, TimeRange>();
  const incoming = new Map(document.draft.transitionOperations.map(op => [op.rightClipId, op.duration]));
  const overlaps = new Map<string, Rational>();
  for (const clip of document.draft.trimOperations) {
    let overlap = overlaps.get(clip.trackId) ?? { num: "0", den: "1" };
    const transition = incoming.get(clip.clipId);
    if (transition) overlap = addEditingTime(overlap, transition);
    overlaps.set(clip.trackId, overlap);
    ranges.set(clip.clipId, {
      start: addEditingTime(clip.recordRange.start, overlap, -1), duration: clip.recordRange.duration,
    });
  }
  return ranges;
}
