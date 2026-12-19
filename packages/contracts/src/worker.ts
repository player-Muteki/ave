import { z } from "zod";
import { HashSchema, NameSchema } from "./primitives.js";

const workerId = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
export const WorkerTaskSchema = z.enum(["transcribe", "segment", "generate", "relight", "enhance", "separate"]);
export type WorkerTask = z.infer<typeof WorkerTaskSchema>;
export const WorkerSpecSchema = z.strictObject({
  id: workerId, label: NameSchema, scope: z.enum(["cloud", "local"]), fingerprint: HashSchema,
  destination: NameSchema.optional(), cost: NameSchema.optional(),
});
export const WorkerStatusSchema = WorkerSpecSchema.extend({ tasks: z.array(WorkerTaskSchema), verified: z.boolean() });
