import { z } from "zod";
import { BlobRefSchema, FrameSchema, IdSchema, RangeSchema } from "./project.js";

const note = z.string().trim().min(1).max(2048);
export const NotesSchema = z.strictObject({ rhythm: note, continuity: note, light: note, captions: note, audio: note });
export const CritiqueSchema = z.strictObject({
  round: z.int().positive(), verdict: z.enum(["refine", "pass"]), notes: NotesSchema,
});
export type Critique = z.infer<typeof CritiqueSchema>;
export const ReviewSchema = z.strictObject({
  id: IdSchema, turn: IdSchema, project: IdSchema, branch: IdSchema, revision: IdSchema, job: IdSchema,
  round: z.int().positive(), at: z.int(), frames: z.array(FrameSchema), range: RangeSchema,
  thumbnail: BlobRefSchema, verdict: z.enum(["watch", "refine", "pass"]), notes: NotesSchema.optional(),
});
export type Review = z.infer<typeof ReviewSchema>;
export const DecisionSchema = z.strictObject({
  project: IdSchema, branch: IdSchema, revision: IdSchema, at: z.int(),
  choice: z.enum(["accept", "revise"]), feedback: z.string().trim().max(16_000),
});
export type Decision = z.infer<typeof DecisionSchema>;
