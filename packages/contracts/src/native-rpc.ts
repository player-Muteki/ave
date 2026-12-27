/** Protocol version 4: the complete native-only workstation surface. */
import { z } from "zod";
import {
  RemoteRoleSchema, RoleSchema, ConversationSchema, PromptSchema, TurnSchema,
  EmptySchema, DeviceSchema, SubscriptionSchema, InvitationSchema,
  ModelCatalogSchema, WorkerStatusSchema,
  type Role,
} from "./general.js";
import {
  NativeCandidateEditRequestSchema,
  NativeCandidateRefSchema,
  NativeCreateProjectSchema,
  NativeCreateFromMediaSchema,
  NativeEditRequestSchema,
  NativeEditResultSchema,
  NativeProjectSchema,
  NativeRevisionSchema,
  NativeStaleReportSchema,
  NativeVersionRefSchema,
  NativeCandidateSchema,
  NativeExportRequestSchema,
  NativeExportPendingSchema,
  NativeExportStatusSchema,
  NativeExportResultSchema,
  NativeExportApproveSchema,
  NativeExportDownloadSchema,
  NativeExportChunkSchema,
  NativePreviewRequestSchema,
  NativePreviewResultSchema,
  NativePreviewDownloadSchema,
  NativePreviewChunkSchema,
  NativeMediaAssetSchema,
  NativeMediaUploadReceiptSchema,
  NativeMediaUploadBeginSchema,
  NativeMediaUploadChunkSchema,
  NativeMediaUploadFinishSchema,
  NativeInterchangeRequestSchema,
  NativeInterchangeResultSchema,
  NativePixelweaveCapabilitiesResultSchema,
  NativePixelweaveCommitRequestSchema,
  NativePixelweaveCommitResultSchema,
  NativePixelweaveConvertRequestSchema,
  NativePixelweaveMediaResultSchema,
  NativePixelweaveObserveRequestSchema,
  NativePixelweaveObserveResultSchema,
  NativePixelweavePrepareRequestSchema,
  NativePixelweavePrepareResultSchema,
  NativePixelweaveRenderRequestSchema,
} from "./native.js";

export const NATIVE_ONLY_PROTOCOL_VERSION = 4;

function op<R extends Role, I extends z.ZodType, O extends z.ZodType>(role: R, input: I, output: O) {
  return { role, input, output };
}

const projectRef = z.strictObject({ project: z.uuid() });
const projectPage = projectRef.extend({ offset: z.int().nonnegative().optional() });
const snapshotRef = z.strictObject({ project: z.uuid(), revision: z.uuid().optional() });

const generalOperations = {
  "workstation.activity": op("owner", EmptySchema, z.strictObject({
    jobs: z.int().nonnegative(), approvals: z.int().nonnegative(),
    turns: z.int().nonnegative(), phones: z.int().nonnegative(),
  })),
  "notification.subscribe": op("viewer", SubscriptionSchema.nullable(), z.null()),
  "device.invite": op("owner", z.strictObject({ role: RemoteRoleSchema }), InvitationSchema),
  "device.list": op("owner", EmptySchema, z.array(DeviceSchema)),
  "device.revoke": op("owner", z.strictObject({ device: z.uuid() }), z.null()),
  "worker.list": op("owner", EmptySchema, z.array(WorkerStatusSchema)),
  "model.catalog": op("owner", EmptySchema, ModelCatalogSchema),
  "model.prefer": op("owner", ModelCatalogSchema.pick({ preferred: true }), ModelCatalogSchema),
  "model.login": op("owner", z.strictObject({ method: z.enum(["browser", "device_code"]) }), ModelCatalogSchema),
  "model.cancel": op("owner", EmptySchema, z.null()),
  "model.logout": op("owner", EmptySchema, ModelCatalogSchema),
} as const;

const nativeProjectOperations = {
  "native.project.list": op("viewer", z.strictObject({ offset: z.int().nonnegative().optional() }), z.array(NativeProjectSchema)),
  "native.project.get": op("viewer", projectRef, NativeProjectSchema),
  "native.project.rename": op("owner", NativeVersionRefSchema.extend({name:z.string().trim().min(1).max(180)}), NativeProjectSchema),
  "native.project.archive": op("owner", NativeVersionRefSchema, NativeProjectSchema),
  "native.project.attach": op("owner", NativeVersionRefSchema.extend({
    assets: NativeCreateFromMediaSchema.shape.assets, requestId: z.uuid(),
  }), NativeProjectSchema),
  "native.project.create": op("owner", NativeCreateProjectSchema, NativeProjectSchema),
  "native.project.createFromMedia": op("owner", NativeCreateFromMediaSchema, NativeProjectSchema),
  "native.project.snapshot": op("viewer", snapshotRef, z.string().min(1)),
  "native.project.edit": op("owner", NativeEditRequestSchema, NativeEditResultSchema),
  "native.project.navigate": op("owner", NativeVersionRefSchema.extend({
    direction: z.enum(["undo", "redo"]),
  }), NativeProjectSchema),
  "native.project.revisions": op("viewer", projectPage, z.array(NativeRevisionSchema)),
  "native.candidate.list": op("viewer", projectRef, z.array(NativeCandidateSchema)),
  "native.candidate.snapshot": op("viewer", NativeCandidateRefSchema, z.string().min(1).max(64 * 1024 * 1024)),
  "native.candidate.create": op("owner", NativeVersionRefSchema.extend({ name: z.string().min(1).max(180) }), NativeCandidateSchema),
  "native.candidate.edit": op("owner", NativeCandidateEditRequestSchema, NativeEditResultSchema),
  "native.candidate.status": op("viewer", NativeCandidateRefSchema, NativeStaleReportSchema),
  "native.candidate.adopt": op("owner", NativeCandidateRefSchema.extend({
    version: z.int().positive(),
    requestId: z.string().min(1).max(128),
  }), NativeProjectSchema),
  "native.candidate.discard": op("owner", NativeCandidateRefSchema, NativeCandidateSchema),
  // Pixelweave is mediated by the daemon. No caller supplies an executable,
  // workspace, upstream project ledger or host path. Verify and audit are
  // mandatory evidence on commit/render rather than raw arbitrary MCP calls.
  "native.pixelweave.capabilities": op("viewer", EmptySchema, NativePixelweaveCapabilitiesResultSchema),
  "native.pixelweave.observe": op("viewer", NativePixelweaveObserveRequestSchema, NativePixelweaveObserveResultSchema),
  "native.pixelweave.prepare": op("owner", NativePixelweavePrepareRequestSchema, NativePixelweavePrepareResultSchema),
  "native.pixelweave.commit": op("owner", NativePixelweaveCommitRequestSchema, NativePixelweaveCommitResultSchema),
  "native.pixelweave.convert": op("owner", NativePixelweaveConvertRequestSchema, NativePixelweaveMediaResultSchema),
  "native.pixelweave.render": op("owner", NativePixelweaveRenderRequestSchema, NativePixelweaveMediaResultSchema),
  "native.chat.ask": op("owner", NativeCandidateRefSchema.extend({
    version: z.int().positive(), prompt: PromptSchema,
  }), TurnSchema),
  "native.chat.page": op("viewer", NativeCandidateRefSchema.extend({
    before: z.uuid().optional(),
  }), ConversationSchema),
  "native.chat.stop": op("owner", NativeCandidateRefSchema.extend({
    turn: z.uuid(),
  }), TurnSchema),
  // Native media enters through daemon-owned temporary storage. Only the
  // chunk method carries a binary request body; finish returns probe metadata
  // that a client can bind into a snapshot, never a host path.
  "native.media.begin": op("operator", NativeMediaUploadBeginSchema, NativeMediaUploadReceiptSchema),
  "native.media.chunk": op("operator", NativeMediaUploadChunkSchema, NativeMediaUploadReceiptSchema),
  "native.media.finish": op("operator", NativeMediaUploadFinishSchema, NativeMediaAssetSchema),
  "native.media.abort": op("operator", z.strictObject({ upload: z.uuid() }), z.null()),
  // A preview is read-only and temporary. It never creates or reuses an
  // export approval, and its download id is not an export digest.
  "native.preview.render": op("viewer", NativePreviewRequestSchema, NativePreviewResultSchema),
  "native.preview.download": op("viewer", NativePreviewDownloadSchema, NativePreviewChunkSchema),
  // An export is requested by an owner or an operator and approved separately.
  // Requesting one never produces a file: it produces something to approve.
  "native.export.request": op("operator", NativeExportRequestSchema, NativeExportPendingSchema),
  "native.export.list": op("operator", projectPage, z.array(NativeExportStatusSchema).max(50)),
  "native.export.approve": op("owner", NativeExportApproveSchema, NativeExportResultSchema.nullable()),
  // Viewers cannot download deliveries. The service additionally binds an
  // operator to its own request and revalidates the downloading device per chunk.
  "native.export.download": op("operator", NativeExportDownloadSchema, NativeExportChunkSchema),
  // An interchange document is read-only output: it describes the timeline
  // and carries no media, so it needs no approval.
  "native.interchange": op("viewer", NativeInterchangeRequestSchema, NativeInterchangeResultSchema),
} as const;

export const nativeV4Operations = { ...generalOperations, ...nativeProjectOperations } as const;
export type NativeV4Method = keyof typeof nativeV4Operations;
export type NativeV4Params<M extends NativeV4Method> = z.input<(typeof nativeV4Operations)[M]["input"]>;
export type NativeV4Input<M extends NativeV4Method> = z.output<(typeof nativeV4Operations)[M]["input"]>;
export type NativeV4Result<M extends NativeV4Method> = z.output<(typeof nativeV4Operations)[M]["output"]>;
export function isNativeV4Method(name: string): name is NativeV4Method {
  return Object.hasOwn(nativeV4Operations, name);
}

const level = { viewer: 0, operator: 1, owner: 2 } as const;

export function nativeV4Permitted(role: Role, method: NativeV4Method): boolean {
  if (method === "notification.subscribe") return role !== "owner";
  return level[role] >= level[nativeV4Operations[method].role];
}

export { RemoteRoleSchema, RoleSchema };
