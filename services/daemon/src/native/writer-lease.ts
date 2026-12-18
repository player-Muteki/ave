/**
 * The single-writer lease for a workstation directory.
 *
 * One daemon may manage a directory at a time. The lease is a separate SQLite
 * connection held in an exclusive transaction for the life of the process, so
 * the operating system releases it even when the daemon is killed. A second
 * daemon that opens the same directory fails immediately rather than waiting,
 * because a waiting writer would be invisible to the user.
 *
 * This deliberately does not use a lock file: a file would survive a crash and
 * need recovery logic that could itself be wrong.
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { editorFailure } from "@ave/contracts";

export class WriterLease {
  private released = false;

  private constructor(private readonly lease: DatabaseSync) {}

  /**
   * Take the lease for a workstation directory. Fails when another process
   * already holds it.
   */
  static acquire(root: string, file = "writer.sqlite"): WriterLease {
    const lease = new DatabaseSync(join(root, file));
    try {
      lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    } catch {
      lease.close();
      editorFailure("WORKER_BUSY", "已有 AVE Daemon 在管理这个工作目录");
    }
    return new WriterLease(lease);
  }

  /** Whether this process still holds the lease. */
  get held(): boolean {
    if (this.released) return false;
    try {
      this.lease.exec("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Release the lease. Safe to call more than once.
   *
   * Closing a connection that is already closed throws, so the second call
   * must not reach it. A caller that releases in a cleanup path and again in
   * a shutdown path should not have to track which one ran.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      this.lease.exec("ROLLBACK");
    } catch {
      // Already released, or the transaction was never open.
    }
    this.lease.close();
  }
}
