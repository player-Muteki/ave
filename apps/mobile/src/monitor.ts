import { isStill, ticksPerSecond, type Clip, type FrameRange, type Job, type Project } from "@ave/contracts";
import { previewAt, previewFrame, sourceAt, toFrame, toSeconds } from "@ave/client-sdk";

export interface TargetFrame {
  job?: Job;
  full?: Job;
  seconds: number;
  clip?: Clip;
  range?: FrameRange;
  asset?: string;
  still?: boolean;
}

export function targetAt(p: Project, jobs: Job[], frame: number, original: boolean, loaded?: string): TargetFrame | undefined {
  if (!original) {
    const { job, seconds, range, full } = previewAt(p, jobs, frame, loaded);
    return { job, seconds, range, full };
  }
  const point = sourceAt(p, frame);
  if (!point) return;
  const asset = point.asset.id;
  const job = jobs.find(j => j.project === p.id && j.input.kind === "proxy" && j.input.asset === asset &&
    !["failed", "cancelled", "rejected"].includes(j.status));
  return { job, seconds: point.seconds, asset, still: isStill(point.asset), clip: point.clip };
}

/** Invert the source time mapping on a single clip. A proxy includes the entire
 * asset, so a seek beyond the trim is clamped to the closest visible frame. */
export function programAt(p: Project, seconds: number, clip?: Clip, range?: FrameRange, heldFrame?: number) {
  const { fps } = p.timeline;
  if (!clip) return previewFrame(p, seconds, range);
  if (heldFrame !== undefined) return Math.max(clip.start, Math.min(clip.end - 1, heldFrame));
  if (clip.speed <= 0) return clip.start;
  const start = clip.sourceIn / ticksPerSecond;
  const stop = clip.sourceOut / ticksPerSecond - toSeconds(1, fps) * clip.speed;
  const elapsed = (clip.reverse ? stop - seconds : seconds - start) / clip.speed;
  return Math.min(clip.end - 1, clip.start + toFrame(elapsed, fps));
}
