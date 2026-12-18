import { z } from "zod";
import { ExportOptionsSchema, JobSchema, EventSchema, ProjectRowSchema } from "./activity.js";
import { DocumentCommandSchema } from "./documents.js";
import { ConversationSchema, MessageSchema, ModelCatalogSchema, PromptSchema, TurnSchema } from "./chat.js";
import { TranscriptSchema, WorkerStatusSchema } from "./worker.js";
import { DecisionSchema, ReviewSchema } from "./review.js";
import {
  IdSchema, NameSchema, HashSchema, ProjectSchema, CreateProjectSchema,
  BatchSchema, RangeSchema, BlobRefSchema, CursorSchema,
} from "./project.js";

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
const endpoint = z.string().max(512).regex(/^wss?:\/\/(?:[\w.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?\/(?:ave|join\/[0-9a-f]{64})$/i);
const address = z.strictObject({ protocol: z.literal(2), urls: z.array(endpoint).min(1).max(16), key: HashSchema });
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
});
export type Auth = z.infer<typeof AuthSchema>;
export const RequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ack"), through: seq }),
  z.strictObject({ type: z.literal("call"), id: z.int().positive(), method: z.string().min(1).max(64), params: z.unknown() }),
]);
export const ResponseSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), role: RoleSchema, device: IdSchema, latest: seq }),
  z.strictObject({ type: z.literal("events"), events: z.array(EventSchema).min(1).max(128) }),
  z.strictObject({ type: z.literal("ok"), id: z.int().positive(), result: z.unknown() }),
  z.strictObject({ type: z.literal("error"), id: seq, code: z.string(), retryable: z.boolean(), sanitizedDetail: z.string() }),
]);

export const ProjectRefSchema = z.strictObject({ project: IdSchema });
export const VersionRefSchema = ProjectRefSchema.extend({ version: z.int().positive() });
export const VideoVersionSchema = z.strictObject({
  id: IdSchema, parents: z.array(IdSchema), series: IdSchema, number: z.int().positive(),
  kind: z.enum(["original", "edit", "merge", "legacy"]), label: z.string(), createdAt: z.int(),
  branch: IdSchema.nullable(),
});
export type VideoVersion = z.infer<typeof VideoVersionSchema>;
const versions = z.strictObject({
  nodes: z.array(VideoVersionSchema), next: z.int().nullable(), branch: IdSchema,
  revision: IdSchema, parents: z.array(IdSchema), dirty: z.boolean(),
  drafts: z.array(z.array(IdSchema)),
});
const thread = ProjectRefSchema.extend({ branch: IdSchema });
const offset = seq.optional();
const job = z.strictObject({ job: IdSchema });
const turn = z.strictObject({ turn: IdSchema });
const empty = z.strictObject({});

export const MediaNameSchema = NameSchema.regex(/^[^\\/:*?"<>|]+$/)
  .refine(s => !/(?:\.fcproj|[. ])$/i.test(s) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
export const TargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("job"), id: IdSchema, part: z.literal("captions").optional() }),
  z.strictObject({ kind: z.literal("review"), id: IdSchema }),
  z.strictObject({ kind: z.literal("cut"), id: IdSchema }),
  ProjectRefSchema.extend({ kind: z.literal("source"), revision: IdSchema, asset: IdSchema,
    rendition: z.literal("edit").optional() }),
]);
export type Target = z.infer<typeof TargetSchema>;
const length = z.int().positive().max(256 * 1024);
const upload = z.strictObject({ upload: IdSchema });
const receipt = upload.extend({ offset: seq });
const cutMode = z.enum(["web", "native"]);
export const CheckoutSchema = VersionRefSchema.extend({
  id: IdSchema, mode: cutMode, revision: IdSchema, cursor: CursorSchema, blob: BlobRefSchema,
  media: z.array(z.strictObject({
    item: z.int().positive(), aliases: z.array(z.int().positive()).optional(), asset: IdSchema, file: MediaNameSchema,
    source: BlobRefSchema,
  })),
});
export type Checkout = z.infer<typeof CheckoutSchema>;
export const CutSaveSchema = VersionRefSchema.extend({
  lease: IdSchema, cursor: CursorSchema, leave: z.boolean(), document: upload.extend({ sha256: HashSchema }).optional(),
});
const chunk = z.strictObject({ offset: seq, length });
export const UploadBeginSchema = VersionRefSchema.extend({
  name: MediaNameSchema, bytes: z.int().positive().max(2 ** 43),
  place: z.boolean(), resume: IdSchema.optional(),
});
function op<R extends Role, I extends z.ZodType, O extends z.ZodType>(role: R, input: I, output: O) {
  return { role, input, output };
}

const panel = thread.extend({
  source: z.union([z.strictObject({ asset: IdSchema, revision: IdSchema }), job]),
});
const documentText = z.string().min(2).max(512_000);
const panelWrite = panel.extend({
  parent: IdSchema, document: documentText, expected: IdSchema.nullable(),
});
export const operations = {
  "version.panel": op("owner", panel.extend({ offset }), z.strictObject({
    base: IdSchema, number: z.int(), latest: IdSchema.nullable(), draft: documentText.nullable(),
    history: z.array(z.strictObject({ id: IdSchema, number: z.int(), document: documentText })),
    next: z.int().nullable(),
  })),
  "version.draft": op("owner", panelWrite, z.null()),
  "version.capture": op("owner", panelWrite.extend({
    version: z.int().positive(), label: NameSchema,
    media: upload.extend({ sha256: HashSchema }).optional(),
  }), z.strictObject({ project: ProjectSchema, node: VideoVersionSchema })),
  "workstation.activity": op("owner", empty, z.strictObject({ jobs: seq, approvals: seq, turns: seq, phones: seq })),
  "project.list": op("viewer", z.strictObject({ offset }), z.array(ProjectRowSchema)),
  "project.get": op("viewer", ProjectRefSchema, ProjectSchema),
  "project.create": op("operator", CreateProjectSchema, ProjectSchema),
  "project.rename": op("operator", VersionRefSchema.extend({ name: NameSchema }), ProjectSchema),
  "project.archive": op("owner", VersionRefSchema, z.null()),
  "project.notify": op("owner", VersionRefSchema.extend({ enabled: z.boolean() }), ProjectSchema),
  "version.list": op("viewer", ProjectRefSchema.extend({ offset: z.int().nonnegative().optional() }), versions),
  "version.checkout": op("owner", VersionRefSchema.extend({ node: IdSchema }), ProjectSchema),
  "version.merge": op("owner", VersionRefSchema.extend({ nodes: z.array(IdSchema).min(2).max(16) }), ProjectSchema),
  "version.commit": op("owner", VersionRefSchema.extend({ label: NameSchema.optional() }), ProjectSchema),
  "version.sync": op("owner", ProjectRefSchema, z.strictObject({ added: z.int(), incomplete: z.boolean() })),
  "project.run": op("owner", VersionRefSchema.extend({ commands: BatchSchema, label: NameSchema.optional() }), ProjectSchema),
  "project.navigate": op("owner", VersionRefSchema.extend({ direction: z.enum(["undo", "redo"]) }), ProjectSchema),
  "branch.fork": op("operator", VersionRefSchema.extend({ name: NameSchema, from: IdSchema.optional(), fresh: z.boolean().optional() }), ProjectSchema),
  "branch.archive": op("owner", VersionRefSchema.extend({ branch: IdSchema }), ProjectSchema),
  "branch.switch": op("operator", VersionRefSchema.extend({ branch: IdSchema }), ProjectSchema),
  "chat.page": op("viewer", thread.extend({ before: IdSchema.optional() }), ConversationSchema),
  "chat.ask": op("operator", VersionRefSchema.extend({ prompt: PromptSchema }), TurnSchema),
  "chat.steer": op("operator", turn.extend({ text: PromptSchema.shape.text }), MessageSchema),
  "chat.stop": op("operator", turn, TurnSchema),
  "review.list": op("viewer", thread.extend({ offset }), z.array(ReviewSchema)),
  "review.current": op("viewer", ProjectRefSchema, DecisionSchema.nullable()),
  "review.decide": op("operator", VersionRefSchema.extend({
    choice: DecisionSchema.shape.choice, feedback: DecisionSchema.shape.feedback.optional(),
  }), DecisionSchema),
  "job.list": op("viewer", ProjectRefSchema.extend({ offset }), z.array(JobSchema)),
  "job.get": op("viewer", job, JobSchema),
  "job.proxy": op("operator", VersionRefSchema.extend({ asset: IdSchema }), JobSchema),
  "job.preview": op("operator", VersionRefSchema.extend({ range: RangeSchema.optional() }), JobSchema),
  "job.export": op("owner", VersionRefSchema.extend({ options: ExportOptionsSchema }), JobSchema),
  "job.document": op("owner", VersionRefSchema.extend({ command: DocumentCommandSchema }), JobSchema),
  "job.approve": op("operator", job.extend({ digest: HashSchema, allow: z.boolean() }), JobSchema),
  "job.cancel": op("operator", job, JobSchema),
  "cut.current": op("owner", empty, CheckoutSchema.nullable()),
  "cut.enter": op("owner", VersionRefSchema.extend({ mode: cutMode, cursor: CursorSchema.optional() }), CheckoutSchema),
  "cut.save": op("owner", CutSaveSchema, ProjectSchema),
  "cut.discard": op("owner", ProjectRefSchema.extend({ lease: IdSchema }), z.null()),
  "upload.begin": op("operator", UploadBeginSchema, receipt),
  "upload.chunk": op("operator", receipt.extend({ sha256: HashSchema }), receipt),
  "upload.abort": op("operator", upload, z.null()),
  "upload.finish": op("operator", upload.extend({ sha256: HashSchema }), ProjectSchema),
  "voice.transcribe": op("operator", upload.extend({ sha256: HashSchema }), TranscriptSchema),
  "download.chunk": op("viewer", chunk.extend({ target: TargetSchema }), chunk.extend({ sha256: HashSchema, blob: BlobRefSchema })),
  "notification.subscribe": op("viewer", SubscriptionSchema.nullable(), z.null()),
  "device.invite": op("owner", z.strictObject({ role: RemoteRoleSchema }), InvitationSchema),
  "device.list": op("owner", empty, z.array(DeviceSchema)),
  "device.revoke": op("owner", z.strictObject({ device: IdSchema }), z.null()),
  "worker.list": op("owner", empty, z.array(WorkerStatusSchema)),
  "model.catalog": op("owner", empty, ModelCatalogSchema),
  "model.prefer": op("owner", ModelCatalogSchema.pick({ preferred: true }), ModelCatalogSchema),
  "model.login": op("owner", z.strictObject({ method: z.enum(["browser", "device_code"]) }), ModelCatalogSchema),
  "model.cancel": op("owner", empty, z.null()),
  "model.logout": op("owner", empty, ModelCatalogSchema),
} as const;

export type Method = keyof typeof operations;
export type Params<M extends Method> = z.input<(typeof operations)[M]["input"]>;
export type Input<M extends Method> = z.output<(typeof operations)[M]["input"]>;
export type Result<M extends Method> = z.output<(typeof operations)[M]["output"]>;
export type RemoteMethod = { [M in Method]: (typeof operations)[M]["role"] extends "owner" ? never : M }[Method];
export function isMethod(name: string): name is Method { return Object.hasOwn(operations, name); }
export function permitted(role: Role, method: Method) {
  if (method === "notification.subscribe") return role !== "owner";
  const level = { viewer: 0, operator: 1, owner: 2 };
  return level[role] >= level[operations[method].role];
}
