import { z } from "zod";
import {
  BlobRefSchema, FrameSchema, HashSchema, IdSchema, JobStatusSchema,
  NameSchema,
} from "./primitives.js";
import { WorkerStatusSchema } from "./worker.js";

/** General workstation wire types, independent of any project file format. */
export const RemoteRoleSchema = z.enum(["viewer", "operator"]);
export const RoleSchema = z.enum(["viewer", "operator", "owner"]);
export type Role = z.infer<typeof RoleSchema>;
export const DeviceSchema = z.strictObject({
  id: IdSchema, name: NameSchema, role: RemoteRoleSchema, pairedAt: z.int(), lastSeen: z.int(),
});
export type Device = z.infer<typeof DeviceSchema>;
export const SubscriptionSchema = z.strictObject({
  to: z.string().max(280).regex(/^(?:Expo|Exponent)PushToken\[[a-zA-Z0-9_-]{8,240}\]$/),
  platform: z.literal("android"), key: HashSchema,
});
export type Subscription = z.infer<typeof SubscriptionSchema>;

export const ProtocolVersionSchema = z.literal(4);
const endpoint = z.string().max(512).regex(/^wss?:\/\/(?:[\w.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?\/(?:ave|join\/[0-9a-f]{64})$/i);
const address = z.strictObject({
  protocol: ProtocolVersionSchema,
  urls: z.array(endpoint).min(1).max(16), key: HashSchema,
});
export const AccessSchema = address.extend({ token: HashSchema });
export type Access = z.infer<typeof AccessSchema>;
export const InvitationSchema = address.extend({
  ticket: HashSchema, name: NameSchema, role: RemoteRoleSchema, expiresAt: z.int().positive(),
});
export type Invitation = z.infer<typeof InvitationSchema>;
const seq = z.int().nonnegative();
export const AuthSchema = z.strictObject({
  type: z.literal("auth"), token: HashSchema, afterSeq: seq,
  pair: z.strictObject({ ticket: HashSchema, name: NameSchema }).optional(),
  protocol: z.literal(4),
});
export type Auth = z.infer<typeof AuthSchema>;
export const RequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ack"), through: seq }),
  z.strictObject({ type: z.literal("call"), id: z.int().positive(), method: z.string().min(1).max(64), params: z.unknown() }),
]);
export const ResponseSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ready"), role: RoleSchema, device: IdSchema, latest: seq,
    protocol: ProtocolVersionSchema,
  }),
  z.strictObject({ type: z.literal("events"), events: z.array(z.lazy(() => EventSchema)).min(1).max(128) }),
  z.strictObject({ type: z.literal("ok"), id: z.int().positive(), result: z.unknown() }),
  z.strictObject({ type: z.literal("error"), id: seq, code: z.string(), retryable: z.boolean(), sanitizedDetail: z.string() }),
]);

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

export const ModelSchema = z.strictObject({
  thinkingLevels: z.array(z.enum(["off","minimal","low","medium","high","xhigh","max"])).optional(),
  id: z.string(), provider: z.string(), label: z.string(), vision: z.boolean(),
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
  thinking: z.enum(["low", "medium", "high"]).optional(),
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

export const EmptySchema = z.strictObject({});
export { WorkerStatusSchema };
export function terminal(status: z.infer<typeof JobStatusSchema>) {
  return status !== "queued" && status !== "running" && status !== "waiting";
}
