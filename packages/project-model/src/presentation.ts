/**
 * Source presentation: the decoded order of a source video's frames, each with
 * an integer PTS and a positive integer duration in the asset's own time base.
 *
 * A presentation index is derived data, never part of a snapshot. It is passed
 * explicitly into every mapping query so that frame selection can only ever be
 * decided by "which source frame covers this moment", never by multiplying an
 * average frame rate by seconds.
 */
import { ModelError, Ratio, halfOpen, type HalfOpen } from "./exact.js";

export interface FrameSpan {
  /** Presentation timestamp in the asset's time base. */
  readonly pts: bigint;
  /** How long this frame is shown, in the same time base. Must be positive. */
  readonly duration: bigint;
}

export type CoverageFailure =
  | { readonly kind: "uncovered"; readonly reason: string }
  | { readonly kind: "outOfRange"; readonly reason: string };

export type Coverage =
  | { readonly kind: "frame"; readonly index: number; readonly span: FrameSpan }
  | CoverageFailure;

/**
 * A validated presentation index. Constructing one proves the spans are
 * strictly increasing, non-overlapping and gap-aware, so no later query has to
 * re-check them.
 */
export class PresentationIndex {
  private readonly spans: readonly FrameSpan[];

  private constructor(spans: readonly FrameSpan[]) {
    this.spans = spans;
  }

  /**
   * @param timeBase the asset's time base, used only to report positions in seconds
   */
  static of(spans: readonly FrameSpan[], timeBase: Ratio): PresentationIndex {
    if (!spans.length) {
      throw new ModelError("INVALID_ARGUMENT", "呈现索引不能为空");
    }
    for (const [i, span] of spans.entries()) {
      if (span.duration <= 0n) {
        throw new ModelError("INVALID_ARGUMENT", `第 ${i} 帧的时长必须为正`);
      }
      if (i === 0) continue;
      const previous = spans[i - 1]!;
      const end = previous.pts + previous.duration;
      if (span.pts === previous.pts) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `呈现索引含重复 PTS ${span.pts.toString()}，无法判定某时刻的覆盖帧`,
        );
      }
      if (span.pts < end) {
        throw new ModelError(
          "INVALID_ARGUMENT",
          `呈现区间重叠：第 ${i - 1} 帧覆盖到 ${end.toString()}，第 ${i} 帧从 ${span.pts.toString()} 开始`,
        );
      }
    }
    void timeBase;
    return new PresentationIndex(spans);
  }

  get frames(): number {
    return this.spans.length;
  }

  span(index: number): FrameSpan {
    const span = this.spans[index];
    if (!span) throw new ModelError("INVALID_ARGUMENT", `源帧 ${index} 超出呈现索引范围`);
    return span;
  }

  all(): readonly FrameSpan[] {
    return this.spans;
  }

  get firstPts(): bigint {
    return this.spans[0]!.pts;
  }

  /** The exclusive end of the last span. */
  get endPts(): bigint {
    const last = this.spans[this.spans.length - 1]!;
    return last.pts + last.duration;
  }

  /** The half-open interval this index actually covers. Gaps are outside it. */
  get covered(): HalfOpen {
    return halfOpen(this.firstPts, this.endPts, "呈现覆盖区间");
  }

  /**
   * Which source frame is on screen at this position.
   *
   * The position is an exact ratio, not an integer tick: a slowed-down clip
   * lands between ticks, and truncating it would make the last interval empty
   * or silently skip a source frame. Several output frames may legitimately
   * resolve to the same source frame.
   */
  coverAt(position: bigint | Ratio): Coverage {
    const at = typeof position === "bigint" ? Ratio.of(position) : position;
    const first = this.firstPts;
    if (at.compare(Ratio.of(first)) < 0) {
      return {
        kind: "uncovered",
        reason: `位置 ${at.toString()} 早于首帧 PTS ${first.toString()}，没有覆盖该时刻的源帧`,
      };
    }
    // Binary search over the sorted spans, comparing exactly.
    let low = 0;
    let high = this.spans.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const span = this.spans[mid]!;
      const start = Ratio.of(span.pts);
      const end = Ratio.of(span.pts + span.duration);
      if (at.compare(start) < 0) {
        high = mid - 1;
      } else if (at.compare(end) >= 0) {
        low = mid + 1;
      } else {
        return { kind: "frame", index: mid, span };
      }
    }
    return {
      kind: "uncovered",
      reason: `位置 ${at.toString()} 落入呈现缺口，没有覆盖该时刻的源帧`,
    };
  }

  /** The half-open interval of one source frame. */
  frameRange(index: number): HalfOpen {
    const span = this.span(index);
    return halfOpen(span.pts, span.pts + span.duration, `源帧 ${index} 的区间`);
  }
}

/**
 * Reject an index that could be confused with a fixed-rate grid. A caller that
 * wants frame numbers from seconds must go through the index, not through this.
 */
export function assertNotAverageRate(seconds: number, frames: number): never {
  throw new ModelError(
    "INVALID_ARGUMENT",
    `不得用平均帧率反推帧号：${seconds} 秒对应 ${frames} 帧的换算未经呈现索引验证`,
  );
}
