import { z } from "zod";
import { BlobRefSchema, FrameSchema, HashSchema, IdSchema, NameSchema, RangeSchema } from "./project.js";

const workerId = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
export const WorkerTaskSchema = z.enum(["transcribe", "segment", "generate", "relight", "enhance", "separate"]);
export type WorkerTask = z.infer<typeof WorkerTaskSchema>;
const point = z.strictObject({ x: z.number().nonnegative(), y: z.number().nonnegative(), foreground: z.boolean() });
const base = z.strictObject({ worker: workerId.optional(), asset: IdSchema });
const language = z.string().regex(/^[a-z]{2,3}$/);
const video = base.extend({ range: RangeSchema });
export const WorkRequestSchema = z.discriminatedUnion("task", [
  base.extend({ task: z.literal("transcribe"), language: language.optional() }),
  video.extend({
    task: z.literal("segment"), subject: NameSchema.optional(),
    anchors: z.array(z.strictObject({ frame: FrameSchema, points: z.array(point).min(1) })).optional(),
  }),
  video.extend({
    task: z.enum(["generate", "relight"]), prompt: z.string().trim().min(1).max(8000),
    maskJob: IdSchema, seed: z.int().nonnegative().optional(),
    references: z.array(z.strictObject({ frame: FrameSchema, asset: IdSchema })).optional(),
  }),
  base.extend({ task: z.enum(["enhance", "separate"]), stem: z.enum(["vocals", "accompaniment"]).optional() }),
]);
export type WorkRequest = z.infer<typeof WorkRequestSchema>;
export const WorkerSpecSchema = z.strictObject({
  id: workerId, label: NameSchema, scope: z.enum(["cloud", "local"]), fingerprint: HashSchema,
  destination: NameSchema.optional(), cost: NameSchema.optional(),
});
export const WorkerStatusSchema = WorkerSpecSchema.extend({ tasks: z.array(WorkerTaskSchema), verified: z.boolean() });
export const WorkerOutputSchema = z.strictObject({
  summary: z.string().max(1000), thumbnail: BlobRefSchema.optional(),
  frames: FrameSchema.optional(), protectedPixels: z.int().nonnegative().optional(),
  changedPixels: z.int().nonnegative().optional(), inferredFrames: FrameSchema.optional(),
});
export const TranscriptSchema = z.strictObject({
  language, words: z.array(z.strictObject({
    text: z.string().min(1).max(1024), start: z.number().nonnegative(),
    end: z.number().nonnegative(), confidence: z.number().min(0).max(1).optional(),
  })),
});
export type Transcript = z.infer<typeof TranscriptSchema>;
