/**
 * What this engine version can actually evaluate.
 *
 * A capability that is not declared here must be recognised and refused at
 * parse time. Silently ignoring an unknown field would let a project lose a
 * freeze, a transition or a curve without anyone noticing.
 */
import { ModelError } from "./exact.js";

export type Capability =
  | "clip.place"
  | "clip.trim"
  | "clip.split"
  | "clip.move"
  | "clip.delete"
  | "clip.rippleDelete"
  | "clip.reverse"
  | "clip.speed"
  | "caption.add"
  | "caption.move"
  | "caption.edit"
  | "layer.transform"
  | "layer.opacity"
  | "audio.gain"
  | "audio.fade"
  | "marker.add"
  | "marker.move"
  | "marker.rename"
  | "marker.remove"
  | "marker.export"
  | "constraint.lockTransform"
  | "constraint.protectContent"
  | "constraint.protectOutput";

/** Declared and implemented in this version. */
export const IMPLEMENTED: ReadonlySet<Capability> = new Set<Capability>([
  "clip.place",
  "clip.trim",
  "clip.split",
  "clip.move",
  "clip.delete",
  "clip.rippleDelete",
  "clip.reverse",
  "clip.speed",
  "caption.add",
  "caption.move",
  "caption.edit",
  "layer.transform",
  "layer.opacity",
  "audio.gain",
  "audio.fade",
  "marker.add",
  "marker.move",
  "marker.rename",
  "marker.remove",
  "marker.export",
  "constraint.lockTransform",
  "constraint.protectContent",
  "constraint.protectOutput",
]);

/**
 * Recognised but not implemented. Naming them keeps the refusal specific, so
 * a user learns which feature is missing rather than getting a generic error.
 */
export const RECOGNISED_UNIMPLEMENTED = [
  "clip.freeze",
  "sequence.transition",
  "keyframe.interpolation",
  "color.hdr",
  "clip.nestedSequence",
  "layer.mask",
  "audio.channelMap",
] as const;

export type UnimplementedCapability = (typeof RECOGNISED_UNIMPLEMENTED)[number];

export function requireCapability(capability: Capability): void {
  if (!IMPLEMENTED.has(capability)) {
    throw new ModelError("CAPABILITY_UNAVAILABLE", `首版不实现 ${capability}`);
  }
}

export function refuseUnimplemented(capability: string, detail: string): never {
  throw new ModelError("CAPABILITY_UNAVAILABLE", `首版不实现 ${capability}：${detail}`);
}

/** Report the implemented set for a client that wants to show what is available. */
export function capabilityReport() {
  return {
    implemented: [...IMPLEMENTED].sort(),
    unimplemented: [...RECOGNISED_UNIMPLEMENTED].sort(),
  };
}
