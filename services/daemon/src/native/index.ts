/**
 * The native project backend.
 *
 * This module is a production entry on purpose, but it is not wired into the
 * daemon's default path. The plan forbids making an unaccepted native backend
 * the default, so nothing in the existing FilmCraft-backed flow imports this
 * file. It exists so the native chain has a real, reachable entry that the
 * boundary gate can account for, and so a later stage can adopt it explicitly
 * rather than by accident.
 *
 * Adopting it means importing this module from the daemon and choosing it for
 * a project by its persisted backend. Until then, a legacy project keeps
 * resolving to the legacy engine and a native project stays native.
 */
export { NativeProjectService } from "./service.js";
export { NativeProjectStore } from "./project-store.js";
export { SnapshotStore } from "./snapshot-store.js";
export { WriterLease } from "./writer-lease.js";
export type {
  NativeProject,
  NativeBranch,
  NativeRevision,
  NativeProjectView,
  BatchResult,
  IdempotencyRecord,
} from "./project-store.js";
export type { StoredSnapshot } from "./snapshot-store.js";
