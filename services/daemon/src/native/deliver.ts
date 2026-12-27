/**
 * Native delivery.
 *
 * A delivery is bound to one plan. Approval is granted for a digest of the
 * revision, the range, the profile and the encoding together, so a change to
 * any of them makes an existing approval unusable rather than quietly applying
 * to something the approver never saw.
 *
 * The produced file is checked by a separate full-stream decode. Timestamp
 * verification uses the shared low-level decoder helper; no other engine or
 * delivery service participates in the native chain or its verification.
 */
import { z } from "zod";
import type { RenderPlan } from "@ave/ave-engine";
import { sha256Bytes } from "@ave/cas";
import { canonicalBytes } from "@ave/project-model";
import { editorFailure } from "@ave/contracts/native";
import type { QualityReport } from "../quality.js";
import type { ContentAddressedStore } from "@ave/cas";
import { dirname } from "node:path";
import { runIsolated } from "./isolated.js";
import { mediaInput, probe } from "../media.js";
import { DecodeTiming, timingOptions, type Expected } from "../decode-timing.js";
import { measureProgram } from "../loudness.js";
import { guardMemory } from "../resource-budget.js";
import { executePlan, type AudioTailAdjustment, type ExecuteOptions, type ExecuteResult } from "./execute.js";
import type { Staging } from "./staging.js";

const decodeTimeout = 24 * 3600_000;

/** What an approval is granted for. Any change here invalidates it. */
export interface ApprovalSubject {
  readonly projectId: string;
  readonly revision: string;
  readonly planDigest: string;
  readonly frames: readonly [number, number];
  readonly profile: string;
  readonly encoding: string;
  /** Authenticated device and caller-supplied id for daemon export requests. */
  readonly actor?: string | null;
  readonly requestId?: string | null;
}

export interface Approval {
  readonly subject: ApprovalSubject;
  /** Hash of the subject. The approver sees this, not the plan itself. */
  readonly digest: string;
  readonly granted: boolean;
  readonly expiresAt: number;
}

export const ApprovalSchema = z.strictObject({
  subject: z.strictObject({
    projectId: z.string().min(1).max(128),
    revision: z.string().min(1).max(128),
    planDigest: z.string().regex(/^[a-f0-9]{64}$/),
    frames: z.tuple([z.int().nonnegative(), z.int().positive()]),
    profile: z.string().min(1).max(64),
    encoding: z.string().min(1).max(64),
    actor: z.string().max(256).nullable().optional(),
    requestId: z.string().min(1).max(128).nullable().optional(),
  }),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  granted: z.boolean(),
  expiresAt: z.int().positive(),
});

/** The digest an approval is granted against. */
export function approvalDigest(subject: ApprovalSubject): string {
  return sha256Bytes(canonicalBytes(subject));
}

/** Describe a plan as an approval subject. */
export function subjectOf(projectId: string, revision: string, renderPlan: RenderPlan): ApprovalSubject {
  return {
    projectId,
    revision,
    planDigest: renderPlan.digest,
    frames: renderPlan.frames,
    profile: renderPlan.profile.kind,
    encoding: renderPlan.encoding.kind,
  };
}

/**
 * Check an approval against what is about to be delivered.
 *
 * Every way an approval can be wrong is refused here: it was refused, it has
 * expired, it was granted for a different subject, or the subject changed
 * since it was granted.
 */
export function assertApproved(approval: Approval | undefined, subject: ApprovalSubject, now = Date.now()): void {
  if (!approval) editorFailure("PERMISSION_DENIED", "需要批准导出");
  if (!approval.granted) editorFailure("PERMISSION_DENIED", "导出已被拒绝");
  if (now >= approval.expiresAt) editorFailure("APPROVAL_EXPIRED", "审批已过期");
  if (approval.digest !== approvalDigest(subject)) {
    editorFailure("INVALID_ARGUMENT", "审批与实际任务不一致");
  }
  // The subject must be the one the approval names, field by field, so a
  // digest collision cannot deliver something the approver never saw.
  const approved = approval.subject;
  if (approved.projectId !== subject.projectId || approved.revision !== subject.revision ||
      approved.planDigest !== subject.planDigest || approved.frames[0] !== subject.frames[0] ||
      approved.frames[1] !== subject.frames[1] || approved.profile !== subject.profile ||
      approved.encoding !== subject.encoding || approved.actor !== subject.actor ||
      approved.requestId !== subject.requestId) {
    editorFailure("REVISION_CONFLICT", "审批绑定的是另一个版本或参数，请重新申请审批");
  }
}

/** The frames, duration and geometry a plan's output must have. */
export function expectedOf(renderPlan: RenderPlan): Expected {
  const frames = renderPlan.frames[1] - renderPlan.frames[0];
  const { profile } = renderPlan;
  const fps = profile.kind === "frame" ? ([1, 1] as const) : profile.fps;
  // Whether the output has sound is decided by what the plan actually
  // contains, not by the encoding profile alone. A project with no audio asset
  // produces a silent file, and expecting a track there would fail a correct
  // render.
  const wantsAudio = renderPlan.encoding.kind === "h264" || renderPlan.encoding.kind === "hevc"
    ? renderPlan.encoding.audio === "aac"
    : renderPlan.encoding.kind === "prores" || renderPlan.encoding.kind === "lossless"
      ? renderPlan.encoding.audio === "pcm"
      : renderPlan.encoding.kind === "pcm" || renderPlan.encoding.kind === "wav" || renderPlan.encoding.kind === "flac";
  // A pure audio encoding produces no picture, so expecting frames there would
  // fail a correct render.
  const audioOnly = renderPlan.encoding.kind === "pcm"
    || renderPlan.encoding.kind === "wav"
    || renderPlan.encoding.kind === "flac";
  const audio = wantsAudio && renderPlan.audio.length > 0;
  return {
    frames: audioOnly ? 0 : frames,
    duration: (frames * fps[1]) / fps[0],
    audio,
    // The program is stereo. Every source the plan names is folded into the
    // pair, so the delivered track must carry two channels whatever the
    // sources carried: a file that lost a side would otherwise pass.
    ...(audio ? { channels: 2 } : {}),
    ...(audioOnly ? {} : { width: profile.width, height: profile.height }),
  };
}

/**
 * Decode a produced file completely and compare it with what the plan promised.
 *
 * This is deliberately a separate pass over the finished file. A render that
 * wrote a truncated tail, dropped its audio track or shortened the timeline
 * cannot hide that from a check that reads the file back from the start.
 */
/** Independently decode one PNG and check its frame, geometry and bit depth. */
async function verifyPng(
  file: string, renderPlan: RenderPlan, signal?: AbortSignal,
): Promise<QualityReport> {
  const { profile, encoding } = renderPlan;
  if (encoding.kind !== "png" || profile.kind !== "frame" ||
      renderPlan.frames[1] - renderPlan.frames[0] !== 1 ||
      profile.frame !== renderPlan.frames[0]) {
    editorFailure("INVALID_ARGUMENT", "PNG 导出必须明确指定成片中的一帧");
  }
  let log = "";
  await runIsolated({
    program: "ffmpeg",
    stage: dirname(file),
    inputs: [file],
    args: [
      "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-xerror", "-err_detect", "explode",
      ...mediaInput, "-f", "png_pipe", "-i", file, "-map", "0", "-vf", "showinfo", "-f", "null", "-",
    ],
    signal,
    timeout: decodeTimeout,
    limit: 64 * 1024,
    onErrorOutput(chunk) { if (log.length < 65_536) log += chunk; },
  });
  const frames = [...log.matchAll(/Parsed_showinfo[^\n]*\bn:\s*(\d+)\s+pts:.*?\bfmt:(\w+).*?\bs:(\d+)x(\d+)/g)];
  const formats = encoding.depth === 16 ? ["rgb48be", "rgba64be"] : ["rgb24", "rgba"];
  if (frames.length !== 1 || frames[0][1] !== "0" || !formats.includes(frames[0][2]) ||
      Number(frames[0][3]) !== profile.width || Number(frames[0][4]) !== profile.height) {
    editorFailure("QA_FAILED", "PNG 帧数、尺寸或位深与审批不一致");
  }
  return {
    width: profile.width, height: profile.height, decodedFrames: 1,
    video: true, audio: false, streams: 1, duration: 0,
    still: { frame: profile.frame, depth: encoding.depth }, checkedAt: Date.now(),
  };
}

export async function verifyOutput(
  file: string,
  renderPlan: RenderPlan,
  signal?: AbortSignal,
): Promise<QualityReport> {
  const expected = expectedOf(renderPlan);
  try {
    // A still image has no container duration. Checking it as a video would
    // reject every valid PNG, so use the still-specific independent decode.
    if (renderPlan.encoding.kind === "png") return await verifyPng(file, renderPlan, signal);
    const info = await probe(file, signal);
    const timing = new DecodeTiming(info, expected);
    // The independent decode reads the produced file and writes nothing, so it
    // runs under the same boundary the render did.
    await runIsolated({
      program: "ffmpeg",
      stage: dirname(file),
      inputs: [file],
      args: [
        "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", ...mediaInput,
        "-i", file, "-map", "0", "-fps_mode", "passthrough", ...timingOptions, "-f", "null", "-",
      ],
      signal,
      timeout: decodeTimeout,
      onOutput: (chunk: Buffer) => timing.accept(chunk),
    });
    const report = timing.finish();
    if (report.audio) report.loudness = await measureProgram(file, signal);
    return report;
  } catch (error) {
    if (signal?.aborted) editorFailure("CANCELLED", "解码复查已取消");
    // The reason a decode failed is the reason the delivery is refused.
    const detail = error instanceof Error ? error.message : String(error);
    editorFailure("QA_FAILED", `独立全流解码或音画校验未通过：${detail.slice(0, 400)}`);
  }
}

export interface DeliverOptions extends Omit<ExecuteOptions, "plan"> {
  readonly plan: RenderPlan;
  readonly projectId: string;
  readonly revision: string;
  readonly approval?: Approval;
  /**
   * The subject the approval was granted for, when it is not the one this
   * plan would produce. A request is approved before its plan exists, so it
   * names the revision's content hash, the range and the format; the plan is
   * compiled afterwards and may not be what the approver saw.
   */
  readonly subject?: ApprovalSubject;
  /** Skip the approval check. Only a preview may do this. */
  readonly preview?: boolean;
}

export interface Delivery {
  readonly file: string;
  readonly directory: string;
  readonly bytes: number;
  readonly planDigest: string;
  readonly qa: QualityReport;
  readonly audioAdjustments: readonly AudioTailAdjustment[];
}

/**
 * Render and deliver.
 *
 * Nothing is published until the independent decode has passed. A refused,
 * expired or mismatched approval produces no file at all.
 */
export async function deliver(options: DeliverOptions): Promise<Delivery> {
  const subject = options.subject ?? subjectOf(options.projectId, options.revision, options.plan);
  if (!options.preview) {
    assertApproved(options.approval, subject);
  }
  const rendered: ExecuteResult & { directory: string } = await executePlan(options);
  try {
    const qa = await guardMemory(
      256 * 1024 * 1024,
      options.signal,
      child => verifyOutput(rendered.file, options.plan, child),
    );
    return {
      file: rendered.file,
      directory: rendered.directory,
      bytes: rendered.bytes,
      planDigest: options.plan.digest,
      qa,
      audioAdjustments: rendered.audioAdjustments,
    };
  } catch (error) {
    // A failed check must not leave a file that looks deliverable.
    await options.staging.release(rendered.directory);
    throw error;
  }
}

export interface ConsistencyReport {
  readonly frames: number;
  readonly sampleRange: readonly [string, string];
  readonly cutFrames: readonly number[];
  readonly consistent: boolean;
}

/**
 * Compare a master and a proxy produced from the same snapshot.
 *
 * The two must agree about every output frame's source, the sample range and
 * the cut positions. A proxy that renders the same project with a different
 * picture in time is not a smaller copy of the master; it is a different film.
 */
export function compareTiming(master: RenderPlan, proxy: RenderPlan): ConsistencyReport {
  const cutFrames: number[] = [];
  for (let i = 1; i < master.frameSources.length; i++) {
    if (master.frameSources[i]!.clipId !== master.frameSources[i - 1]!.clipId) {
      cutFrames.push(master.frameSources[i]!.frame);
    }
  }
  const sameFrames = master.frameSources.length === proxy.frameSources.length &&
    master.frameSources.every((entry, i) => {
      const other = proxy.frameSources[i]!;
      return entry.frame === other.frame && entry.clipId === other.clipId &&
        entry.assetId === other.assetId && entry.sourceFrame === other.sourceFrame;
    });
  const sameSamples = master.sampleRange[0] === proxy.sampleRange[0] &&
    master.sampleRange[1] === proxy.sampleRange[1];
  const sameCaptions = master.captions.length === proxy.captions.length &&
    master.captions.every((cue, i) => {
      const other = proxy.captions[i]!;
      return cue.id === other.id && cue.frames[0] === other.frames[0] && cue.frames[1] === other.frames[1];
    });
  return {
    frames: master.frameSources.length,
    sampleRange: master.sampleRange,
    cutFrames,
    consistent: sameFrames && sameSamples && sameCaptions,
  };
}

export type { Staging, ContentAddressedStore };
