import { z } from "zod";
import {
  EditingDifferenceSchema,
  EditingDocumentSchema,
  EditingOperationSchema,
  EditingScopeSchema,
  EditorPrincipalSchema,
  ProjectRequestSchema,
  TimeRangeSchema,
} from "./v1.js";

const projectId = ProjectRequestSchema.shape.projectId;
const id = projectId;
const version = z.number().int().positive();
const baseVersion = z.number().int().nonnegative();
export const EditingVersionSummarySchema = z
  .object({
    projectId,
    version,
    parentVersion: baseVersion,
    author: EditorPrincipalSchema.shape.principalId,
    createdAt: z.string().datetime(),
    kind: z.enum(["initial", "manual", "candidate", "restore", "undo", "redo"]),
    summary: z.string(),
    source: z
      .object({
        conversationId: id.optional(),
        runId: id.optional(),
        planId: id.optional(),
        candidateId: id.optional(),
        restoredVersion: version.optional(),
      })
      .strict(),
  })
  .strict();
export type EditingVersionSummary = z.infer<typeof EditingVersionSummarySchema>;
export const EditingVersionSchema = EditingVersionSummarySchema.extend({
  document: EditingDocumentSchema,
});
export type EditingVersion = z.infer<typeof EditingVersionSchema>;

export const EditingCandidateSchema = z
  .object({
    projectId,
    candidateId: id,
    conversationId: id,
    planId: id,
    runId: id,
    baseVersion,
    createdAt: z.string().datetime(),
    status: z.enum(["pending", "applied", "discarded", "stale"]),
    document: EditingDocumentSchema,
    scope: EditingScopeSchema,
    differences: z.array(EditingDifferenceSchema),
  })
  .strict();
export type EditingCandidate = z.infer<typeof EditingCandidateSchema>;

export const RenderEditingVersionInputSchema = z
  .object({
    projectId,
    requestId: id,
    version: baseVersion,
    candidateId: id.optional(),
    purpose: z.enum(["preview", "export"]),
    range: TimeRangeSchema.optional(),
  })
  .strict();
export type RenderEditingVersionInput = z.infer<
  typeof RenderEditingVersionInputSchema
>;
export const EditingRenderSchema = RenderEditingVersionInputSchema.omit({
  projectId: true,
}).extend({
  planId: id, previewJobId: id.optional(),
  projectedFrom: z.object({version:baseVersion,candidateId:id.optional()}).strict().optional(),
});
export type EditingRender = z.infer<typeof EditingRenderSchema>;

export const EditingStateSchema = z
  .object({
    current: EditingVersionSchema.nullable(),
    candidates: z.array(EditingCandidateSchema),
    nextBeforeCandidateId: id.optional(),
    canUndo: z.boolean(),
    canRedo: z.boolean(),
    renders: z.array(EditingRenderSchema),
  })
  .strict();
export type EditingState = z.infer<typeof EditingStateSchema>;
export const GetEditingStateInputSchema = z
  .object({ projectId, conversationId: id.optional(), beforeCandidateId: id.optional() })
  .strict();
export const GetEditingVersionInputSchema = z
  .object({ projectId, version })
  .strict();
export const ListEditingHistoryInputSchema = z
  .object({
    projectId,
    beforeVersion: version.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const EditingHistorySchema = z
  .object({
    versions: z.array(EditingVersionSummarySchema),
    nextBeforeVersion: version.optional(),
  })
  .strict();
export type EditingHistory = z.infer<typeof EditingHistorySchema>;
const mutation = z
  .object({
    projectId,
    requestId: id,
    baseVersion,
    conversationId: id.optional(),
  })
  .strict();
export const ChangeEditingSequenceInputSchema = z.discriminatedUnion("action", [
  mutation
    .extend({
      action: z.literal("initialize"),
      planId: id.optional(),
      document: EditingDocumentSchema.optional(),
    })
    .refine(
      (input) => Boolean(input.planId) !== Boolean(input.document),
      "请选择明确的方案或手动草稿",
    ),
  mutation.extend({
    action: z.literal("edit"),
    changes: z.array(EditingOperationSchema).min(1).max(256),
  }),
  mutation.extend({
    action: z.literal("apply"),
    candidateId: id,
    conversationId: id,
  }),
  mutation.extend({
    action: z.literal("discard"),
    candidateId: id,
    conversationId: id,
  }),
  mutation.extend({ action: z.literal("restore"), version }),
  mutation.extend({ action: z.literal("undo") }),
  mutation.extend({ action: z.literal("redo") }),
]);
export type ChangeEditingSequenceInput = z.infer<
  typeof ChangeEditingSequenceInputSchema
>;
export const getEditingStateRpc = {
  name: "video.v1.get_editing_state",
  input: GetEditingStateInputSchema,
  output: EditingStateSchema,
};
export const getEditingVersionRpc = {
  name: "video.v1.get_editing_version",
  input: GetEditingVersionInputSchema,
  output: EditingVersionSchema,
};
export const listEditingHistoryRpc = {
  name: "video.v1.list_editing_history",
  input: ListEditingHistoryInputSchema,
  output: EditingHistorySchema,
};
export const changeEditingSequenceRpc = {
  name: "video.v1.change_editing_sequence",
  input: ChangeEditingSequenceInputSchema,
  output: EditingStateSchema,
};
export const RenderEditingVersionResultSchema = EditingRenderSchema.clone();
export const renderEditingVersionRpc = {
  name: "video.v1.render_editing_version",
  input: RenderEditingVersionInputSchema,
  output: RenderEditingVersionResultSchema,
};
