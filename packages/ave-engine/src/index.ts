/**
 * @ave/ave-engine — evaluate typed operations against an immutable project
 * snapshot.
 *
 * The engine has no database, no session, no approval and no process. It takes
 * a snapshot and a request, and returns a new snapshot with the difference, the
 * affected ranges and how each object's identity changed. The daemon owns
 * persistence, locks, permissions and task execution.
 */
export {
  OperationSchema,
  EditRequestSchema,
  parseOperations,
  APPROVAL_OPERATIONS,
  READ_ONLY_KINDS,
  type Operation,
  type OperationKind,
  type EditRequest,
} from "./operations.js";

export {
  apply,
  type ApplyResult,
  type ApplyOptions,
  type DiffEntry,
  type AffectedRange,
  type AnchorChange,
} from "./apply.js";

export {
  plan,
  sourceTable,
  sourcePositionOf,
  type RenderPlan,
  type PlanOptions,
  type OutputProfile,
  type EncodingProfile,
  type FrameSource,
  type LayerOp,
  type CaptionOp,
  type AudioOp,
} from "./plan.js";

export { sha256Bytes } from "./digest.js";
