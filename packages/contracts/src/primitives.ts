import { z } from "zod";

/** Shared wire primitives with no project-format or engine dependency. */
export const IdSchema = z.uuid();
export const HashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const NameSchema = z.string().trim().min(1).max(180).regex(/^[^\u0000-\u001f]+$/);
export const BlobRefSchema = z.strictObject({
  sha256: HashSchema,
  bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  mediaType: z.string().min(1).max(128),
});
export type BlobRef = z.infer<typeof BlobRefSchema>;
export const FrameSchema = z.int().nonnegative();
export const RangeSchema = z.strictObject({ start: FrameSchema, end: FrameSchema })
  .refine(({ start, end }) => end > start, "需要非空的左闭右开帧区间");
export type FrameRange = z.infer<typeof RangeSchema>;
export const RateSchema = z.strictObject({ num: z.int().positive(), den: z.int().positive() });
export type Rate = z.infer<typeof RateSchema>;
export const CursorSchema = z.strictObject({ frame: FrameSchema, selection: z.array(z.int().positive()).max(8192) });
export type Cursor = z.infer<typeof CursorSchema>;
export const JobStatusSchema = z.enum(["waiting", "queued", "running", "succeeded", "failed", "cancelled", "rejected"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;
