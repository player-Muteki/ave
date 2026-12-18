/**
 * Protocol version 3: the native project methods.
 *
 * Version 2 keeps its own registry and is unchanged, so an existing client
 * keeps working and never receives a payload it cannot parse. Version 3 adds
 * the native backend and its own event kinds.
 *
 * A native method never expresses itself as a legacy command. `project.run`
 * and `cut.*` serve the legacy format only; a native operation that arrived
 * through them would be a native edit wearing a legacy disguise.
 */
import { z } from "zod";
import { RemoteRoleSchema, RoleSchema } from "./rpc.js";
import {
  NativeCandidateEditRequestSchema,
  NativeCandidateRefSchema,
  NativeCreateProjectSchema,
  NativeEditRequestSchema,
  NativeEditResultSchema,
  NativeProjectSchema,
  NativeRevisionSchema,
  NativeStaleReportSchema,
  NativeVersionRefSchema,
  NativeCandidateSchema,
  NativeExportRequestSchema,
  NativeExportPendingSchema,
  NativeExportResultSchema,
  NativeExportApproveSchema,
  NativeInterchangeRequestSchema,
  NativeInterchangeResultSchema,
  NativeMigrationRefSchema,
  NativeMigrationReportSchema,
  NativeMigrationExecuteSchema,
  NativeMigrationResultSchema,
  NativeMigrationHistorySchema,
} from "./native.js";

export const PROTOCOL_VERSION = 3;

type Role = z.infer<typeof RoleSchema>;

function op<R extends Role, I extends z.ZodType, O extends z.ZodType>(role: R, input: I, output: O) {
  return { role, input, output };
}

const projectRef = z.strictObject({ project: z.uuid() });
const projectPage = projectRef.extend({ offset: z.int().nonnegative().optional() });
const snapshotRef = z.strictObject({ project: z.uuid(), revision: z.uuid().optional() });

export const nativeOperations = {
  "native.project.list": op("viewer", z.strictObject({ offset: z.int().nonnegative().optional() }), z.array(NativeProjectSchema)),
  "native.project.get": op("viewer", projectRef, NativeProjectSchema),
  "native.project.create": op("owner", NativeCreateProjectSchema, NativeProjectSchema),
  "native.project.snapshot": op("viewer", snapshotRef, z.string().min(1)),
  "native.project.edit": op("owner", NativeEditRequestSchema, NativeEditResultSchema),
  "native.project.navigate": op("owner", NativeVersionRefSchema.extend({
    direction: z.enum(["undo", "redo"]),
  }), NativeProjectSchema),
  "native.project.revisions": op("viewer", projectPage, z.array(NativeRevisionSchema)),
  "native.candidate.list": op("viewer", projectRef, z.array(NativeCandidateSchema)),
  "native.candidate.create": op("owner", NativeVersionRefSchema.extend({ name: z.string().min(1).max(180) }), NativeCandidateSchema),
  "native.candidate.edit": op("owner", NativeCandidateEditRequestSchema, NativeEditResultSchema),
  "native.candidate.status": op("viewer", NativeCandidateRefSchema, NativeStaleReportSchema),
  "native.candidate.adopt": op("owner", NativeCandidateRefSchema.extend({
    version: z.int().positive(),
    requestId: z.string().min(1).max(128),
  }), NativeProjectSchema),
  "native.candidate.discard": op("owner", NativeCandidateRefSchema, NativeCandidateSchema),
  // An export is requested by an owner or an operator and approved separately.
  // Requesting one never produces a file: it produces something to approve.
  "native.export.request": op("operator", NativeExportRequestSchema, NativeExportPendingSchema),
  "native.export.approve": op("owner", NativeExportApproveSchema, NativeExportResultSchema.nullable()),
  // An interchange document is read-only output: it describes the timeline
  // and carries no media, so it needs no approval.
  "native.interchange": op("viewer", NativeInterchangeRequestSchema, NativeInterchangeResultSchema),
  // A migration report reads a legacy revision and writes nothing, so anyone
  // who may read the project may ask for one.
  "native.migration.report": op("viewer", NativeMigrationRefSchema, NativeMigrationReportSchema),
  // Executing a migration creates a native project, so it is an owner action.
  "native.migration.execute": op("owner", NativeMigrationExecuteSchema, NativeMigrationResultSchema),
  // The legacy tool history a migrated project came from is read-only, so a
  // viewer may read it.
  "native.migration.history": op("viewer", projectRef, NativeMigrationHistorySchema),
} as const;

export type NativeMethod = keyof typeof nativeOperations;
export type NativeParams<M extends NativeMethod> = z.input<(typeof nativeOperations)[M]["input"]>;
export type NativeInput<M extends NativeMethod> = z.output<(typeof nativeOperations)[M]["input"]>;
export type NativeResult<M extends NativeMethod> = z.output<(typeof nativeOperations)[M]["output"]>;

export function isNativeMethod(name: string): name is NativeMethod {
  return Object.hasOwn(nativeOperations, name);
}

const level = { viewer: 0, operator: 1, owner: 2 } as const;

export function nativePermitted(role: Role, method: NativeMethod): boolean {
  return level[role] >= level[nativeOperations[method].role];
}

export { RemoteRoleSchema, RoleSchema };
