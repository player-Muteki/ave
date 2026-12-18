import { z } from "zod";
import { BlobRefSchema, FrameSchema, IdSchema } from "./project.js";
import { JobStatusSchema } from "./activity.js";

const thinkingLevel = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const ModelSchema = z.strictObject({
  id: z.string(), provider: z.string(), label: z.string(), vision: z.boolean(),
  thinkingLevels: z.array(thinkingLevel).optional(),
});
const modelId = z.string().min(1).max(320);
export const ModelCatalogSchema = z.strictObject({
  codexRemaining: z.number().min(0).max(100).optional(),
  models: z.array(ModelSchema), subscription: z.boolean(), preferred: modelId.nullable(), automatic: modelId.nullable(),
});
export const PromptSchema = z.strictObject({
  text: z.string().trim().min(1).max(64_000),
  mode: z.enum(["plan", "edit"]),
  model: modelId.optional(),
  thinking: thinkingLevel.optional(),
});
export type Prompt = z.infer<typeof PromptSchema>;
export const TurnSchema = z.strictObject({
  id: IdSchema, project: IdSchema, branch: IdSchema, mode: z.enum(["plan", "edit"]),
  createdAt: z.int(), status: JobStatusSchema, error: z.string().optional(),
});
export type Turn = z.infer<typeof TurnSchema>;
export const MessageSchema = z.strictObject({
  id: IdSchema, turn: IdSchema, at: z.int(), kind: z.enum(["user", "assistant", "tool", "review", "notice"]),
  text: z.string(), status: JobStatusSchema.optional(), elapsedMs: z.int().optional(),
  sourceVideo: z.strictObject({ asset: IdSchema, revision: IdSchema, name: z.string() }).optional(),
  preview: z.strictObject({ delivery: z.literal(true).optional(), job: IdSchema, revision: IdSchema, version: z.int().positive() }).optional(),
  trace: z.strictObject({
    command: z.string().max(4096).optional(), parameters: z.string().max(4096).optional(),
    output: z.string().max(4096).optional(),
  }).optional(),
  reviewId: IdSchema.optional(), tool: z.string().optional(), frames: z.array(FrameSchema).optional(), thumbnail: BlobRefSchema.optional(),
});
export type ChatMessage = z.infer<typeof MessageSchema>;
export const ConversationSchema = z.strictObject({
  turn: TurnSchema.nullable(), messages: z.array(MessageSchema), more: z.boolean(),
});
export type Conversation = z.infer<typeof ConversationSchema>;
