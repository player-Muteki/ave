/**
 * A digest primitive for the kernel packages.
 *
 * The project model deliberately does not hash, because a digest is a platform
 * concern rather than a property of a project. The engine needs one to bind a
 * render plan to the revision and parameters that produced it, so the primitive
 * lives here and nowhere lower.
 */
import { createHash } from "node:crypto";

/** SHA-256 of bytes, as lowercase hex. */
export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
