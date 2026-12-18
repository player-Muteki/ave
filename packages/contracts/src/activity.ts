import { z } from "zod";
import { editorFailure } from "./errors.js";
import { DocumentCommandSchema, DocumentReportSchema, documentFormat, documentTypes } from "./documents.js";
import { WorkRequestSchema, WorkerSpecSchema, WorkerOutputSchema } from "./worker.js";
import { BlobRefSchema, FrameSchema, HashSchema, IdSchema, RangeSchema, ProjectSummarySchema } from "./project.js";

export function audioExport(format: string) {
  return format === "wav" || format === "flac";
}

const CaptionFormat = z.enum(["srt", "vtt"]);
const BitDepth = z.union([z.literal(8), z.literal(16)]);
export const ExportOptionsSchema = z.strictObject({
  format: z.enum(["h264", "hevc", "prores", "wav", "flac", "png"]),
  frame: FrameSchema.optional(), depth: BitDepth.optional(),
  quality: z.int().min(0).max(100).optional(),
  range: RangeSchema.optional(),
  loudnessLufs: z.number().min(-50).max(-5).optional(),
  burnCaptions: z.boolean().optional(), captionSidecar: CaptionFormat.optional(),
}).refine(o => !(o.burnCaptions && audioExport(o.format)), "纯音频不能嵌入字幕")
  .refine(o => o.format === "png"
    ? o.frame !== undefined && !o.range && o.quality === undefined && o.loudnessLufs === undefined &&
      !o.captionSidecar && o.burnCaptions !== false
    : o.frame === undefined && o.depth === undefined, "单帧导出须指定帧号，只能设置 PNG 位深并保留可见字幕");
export type ExportOptions = z.infer<typeof ExportOptionsSchema>;
export const QualityReportSchema = z.strictObject({
  decodedFrames: z.int().nonnegative(), video: z.boolean(), audio: z.boolean(),
  streams: z.int().positive(), duration: z.number().nonnegative(), checkedAt: z.int(),
  still: z.strictObject({ frame: FrameSchema, depth: BitDepth }).optional(),
  width: z.int().positive().optional(), height: z.int().positive().optional(),
  loudness: z.strictObject({
    integratedLufs: z.number().nullable(), truePeakDbtp: z.number().nullable(), targetLufs: z.number().optional(),
  }).optional(),
  timing: z.array(z.strictObject({
    codec: z.string().optional(),
    type: z.enum(["video", "audio"]), frames: z.int().positive(), samples: z.int().nonnegative(),
    start: z.number(), end: z.number(), maxDrift: z.number().nonnegative(),
  })).optional(),
}).refine(q => q.still
  ? q.video && !q.audio && q.decodedFrames === 1 && q.streams === 1 && q.duration === 0 && !!q.width && !!q.height
  : q.duration > 0);
export type QualityReport = z.infer<typeof QualityReportSchema>;
export const JobInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("export"), options: ExportOptionsSchema }),
  z.strictObject({ kind: z.literal("document"), command: DocumentCommandSchema }),
  z.strictObject({ kind: z.literal("preview"), range: RangeSchema.optional(), burnCaptions: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("proxy"), asset: IdSchema }),
  z.strictObject({ kind: z.literal("worker"), worker: WorkerSpecSchema, request: WorkRequestSchema }),
]);
export type JobInput = z.infer<typeof JobInputSchema>;
export const JobStatusSchema = z.enum(["waiting", "queued", "running", "succeeded", "failed", "cancelled", "rejected"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;
export const ProjectRowSchema = ProjectSummarySchema.extend({
  activity: z.array(z.strictObject({
    branch: IdSchema, turn: JobStatusSchema.nullable(), waiting: z.int().nonnegative(),
    running: z.int().nonnegative(), queued: z.int().nonnegative(),
  })),
});
export type ProjectRow = z.infer<typeof ProjectRowSchema>;
export const JobResultSchema = z.strictObject({
  blob: BlobRefSchema, qa: QualityReportSchema.optional(), worker: WorkerOutputSchema.optional(),
  document: DocumentReportSchema.optional(),
  sidecar: z.strictObject({ format: CaptionFormat, cues: z.int().positive(), blob: BlobRefSchema }).optional(),
});
export type JobResult = z.infer<typeof JobResultSchema>;
export const JobSchema = z.strictObject({
  id: IdSchema, project: IdSchema, branch: IdSchema, revision: IdSchema, version: z.int().positive(),
  createdAt: z.int(), updatedAt: z.int(), input: JobInputSchema, label: z.string(), step: z.string(),
  status: JobStatusSchema,
  approval: z.strictObject({
    digest: HashSchema, summary: z.string(), expiresAt: z.int(), decidedAt: z.int().optional(), granted: z.boolean().optional(),
  }).optional(),
  error: z.string().optional(), result: JobResultSchema.optional(),
});
export type Job = z.infer<typeof JobSchema>;
export function approvedDelivery(job: Job, part?: "captions") {
  if (job.input.kind === "document") {
    const format = documentFormat(job.input.command);
    if (part || job.status !== "succeeded" || !job.approval?.granted ||
        job.result?.document?.format !== format || job.result.blob.mediaType !== documentTypes[format])
      editorFailure("WORKFLOW_STATE", "需要一份经审批且通过格式检查的文件");
    return job.result.blob;
  }
  if (job.input.kind !== "export" || job.status !== "succeeded" || !job.approval?.granted || !job.result?.qa)
    editorFailure("WORKFLOW_STATE", "需要一份经审批并通过全流解码复查的成片");
  const { options } = job.input;
  const { still } = job.result.qa;
  if (options.format === "png" && (!still || options.frame !== still.frame || options.depth !== still.depth ||
      job.result.blob.mediaType !== "image/png"))
    editorFailure("WORKFLOW_STATE", "单帧导出与批准的帧号或位深不符");
  if (!part) return job.result.blob;
  const { sidecar } = job.result;
  if (!sidecar || sidecar.format !== job.input.options.captionSidecar ||
      sidecar.blob.mediaType !== (sidecar.format === "srt" ? "application/x-subrip" : "text/vtt"))
    editorFailure("WORKFLOW_STATE", "没有经审批并通过校验的外挂字幕");
  return sidecar.blob;
}

export function pendingVideoDelivery(job: Job) {
  return job.input.kind === "export" && job.input.options.format !== "png" && !audioExport(job.input.options.format) &&
    !!job.approval?.granted && (job.status === "queued" || job.status === "running");
}

export function isVideoDelivery(job: Job) {
  if (job.input.kind !== "export" || job.input.options.format === "png" || audioExport(job.input.options.format) ||
      job.status !== "succeeded" || !job.approval?.granted || !job.result?.qa || job.result.qa.still) return false;
  return job.result.blob.mediaType.startsWith("video/");
}

export function terminal(status: JobStatus) {
  return status !== "queued" && status !== "running" && status !== "waiting";
}

export const EventSchema = z.strictObject({
  seq: z.int().positive(), at: z.int(), project: IdSchema,
  kind: z.enum(["project", "job", "conversation", "review", "devices"]),
  ref: IdSchema, branch: IdSchema.optional(), summary: z.string().optional(),
  status: JobStatusSchema.optional(), notify: z.boolean().optional(),
});
export type StudioEvent = z.infer<typeof EventSchema>;
export type EventListener = (event: StudioEvent) => void;

export const NoticeSchema = z.strictObject({
  title: z.string().min(1).max(180), body: z.string().min(1).max(180),
  project: IdSchema, seq: z.int().positive(), at: z.int().positive(),
});
export type Notice = z.infer<typeof NoticeSchema>;
export function noticeFor(event: StudioEvent, title: string): Notice | undefined {
  if (!event.notify || !event.status || !event.summary || !["job", "conversation"].includes(event.kind)) return;
  const body = event.kind === "job" ? event.summary : ({
    waiting: "剪辑正在等待审批", succeeded: "本轮剪辑已完成，请审片", failed: "剪辑遇到问题，请查看对话",
    rejected: "已驳回操作", cancelled: "本轮剪辑已停止", running: "正在剪辑", queued: "剪辑已排队",
  } as const)[event.status];
  return NoticeSchema.parse({ title, body: body.slice(0, 180), project: event.project, seq: event.seq, at: event.at });
}
