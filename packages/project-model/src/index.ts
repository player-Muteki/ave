/**
 * @ave/project-model — the AVE project snapshot, its invariants and its time
 * mapping.
 *
 * This package is pure: it depends on nothing but a schema validator. It has
 * no database, no session, no approval, no device permission, no filesystem
 * and no engine command. A project can be interpreted without any of them.
 */
export {
  Ratio,
  ModelError,
  MAX_SAFE,
  MIN_SAFE,
  gcd,
  isSafeInteger,
  parseExactInteger,
  formatExactInteger,
  halfOpen,
  contains,
  overlaps,
  lengthOf,
  type HalfOpen,
  type ExactInteger,
  type ModelErrorCode,
} from "./exact.js";

export {
  PresentationIndex,
  assertNotAverageRate,
  type FrameSpan,
  type Coverage,
  type CoverageFailure,
} from "./presentation.js";

export * from "./model.js";

export {
  IMPLEMENTED,
  RECOGNISED_UNIMPLEMENTED,
  requireCapability,
  refuseUnimplemented,
  capabilityReport,
  type Capability,
  type UnimplementedCapability,
} from "./capabilities.js";

export { parseSnapshot, LIMITS, type ParseOptions } from "./parse.js";
export { checkInvariants } from "./invariants.js";

export {
  clipMappings,
  sequenceFrames,
  sourceRangeAt,
  resolveFrame,
  resolveAll,
  cutPoints,
  adjacentCuts,
  clipsUsingSource,
  outputPositionOf,
  outputRangeOf,
  SampleGrid,
  sampleGrid,
  sourceSampleRange,
  captionsAt,
  layersAt,
  markersAt,
  markersOf,
  tracksOf,
  type ClipMapping,
  type ResolvedFrame,
  type FrameResolution,
} from "./mapping.js";

export {
  constraintLabel,
  resolveContentAnchor,
  outputAnchorHolds,
  checkConstraints,
  resolveAnnotations,
  assertConstraints,
  type AnchorStatus,
  type ConstraintCheck,
  type AnnotationStatus,
} from "./anchors.js";

export { canonicalize, canonicalBytes } from "./canonical.js";

export {
  EvidenceSchema,
  EvidenceKindSchema,
  FindingSchema,
  ClaimSchema,
  supports,
  supportsFinding,
  isOpen,
  openFindings,
  type Evidence,
  type EvidenceKind,
  type Finding,
  type Claim,
  type ClaimCheck,
} from "./evidence.js";

export {
  ReviewOutcomeSchema,
  ReviewRecordSchema,
  hasBudget,
  stopReport,
  mayPass,
  type ReviewOutcome,
  type ReviewRecord,
  type Budget,
  type StopReport,
} from "./review-state.js";
