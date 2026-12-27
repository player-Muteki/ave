/**
 * Immutable snapshot content.
 *
 * A snapshot is published as canonical bytes in the content-addressed store,
 * never as a file the daemon rewrites in place. The content hash identifies the
 * work; a revision id records one historical event; a monotonic version number
 * stops a stale write from landing after an undo. The three are deliberately
 * separate and never substituted for one another.
 *
 * Publishing order is: write the bytes, verify them, seal them, then let the
 * caller register the revision in one database transaction. A crash before the
 * transaction leaves unreferenced content that the collector removes; a crash
 * after it leaves a complete new revision. There is no window where a revision
 * points at content that is not there.
 */
import { canonicalBytes, parseSnapshot, type Snapshot } from "@ave/project-model";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import { editorFailure } from "@ave/contracts";
import type { BlobRef } from "@ave/contracts";

export interface StoredSnapshot {
  /** Content hash of the canonical bytes. Identifies the work. */
  readonly hash: string;
  readonly bytes: number;
  readonly blob: BlobRef;
}

export class SnapshotStore {
  constructor(private readonly cas: ContentAddressedStore) {}

  /**
   * Every snapshot content this store has published, by content hash.
   *
   * A collector may only consider content it knows it published. Original media
   * lives in the same store and is never published through here, so this is
   * what keeps a collector from treating a project's source material as an
   * orphan. It is persisted, because an orphan left by an interrupted
   * transaction is exactly what a restart has to be able to collect.
   */
  private readonly publishedHashes = new Set<string>();

  /** Record a published hash so a later collection may consider it. */
  notePublished(hash: string): void {
    this.publishedHashes.add(hash);
  }

  /** Canonical bytes of a snapshot. Two equal works produce equal bytes. */
  canonical(snapshot: Snapshot): Uint8Array {
    return canonicalBytes(snapshot);
  }

  /** The content hash a snapshot would have, without publishing it. */
  hashOf(snapshot: Snapshot): string {
    return sha256Bytes(this.canonical(snapshot));
  }

  /**
   * Publish a snapshot. The content is immutable: the same hash always refers
   * to the same bytes, so an existing object is reused rather than rewritten.
   */
  async publish(snapshot: Snapshot): Promise<StoredSnapshot> {
    // Re-parse before publishing so a caller cannot store a project that the
    // model would later refuse to interpret.
    const validated = parseSnapshot(snapshot);
    const bytes = this.canonical(validated);
    const hash = sha256Bytes(bytes);
    const blob = await this.cas.putBytes(bytes, "application/vnd.ave.snapshot+json");
    if (blob.sha256 !== hash) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "快照内容哈希与发布结果不一致");
    }
    if (!await this.cas.verifyBlob(blob)) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "快照未通过完整性校验");
    }
    this.notePublished(hash);
    return { hash, bytes: bytes.byteLength, blob };
  }

  /** The snapshot content this store published, for a collector's candidates. */
  published(): string[] {
    return [...this.publishedHashes];
  }

  /** Read a published snapshot back, verifying it against its hash. */
  async read(blob: BlobRef): Promise<Snapshot> {
    const bytes = await this.cas.readBytes(blob);
    if (sha256Bytes(bytes) !== blob.sha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "快照内容与登记的哈希不一致");
    }
    return parseSnapshot(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }

  /** Every resource a snapshot references, by content hash. */
  referencedResources(snapshot: Snapshot): { sha256: string; kind: "asset" | "font" }[] {
    return [
      ...snapshot.assets.map(asset => ({ sha256: asset.sha256, kind: "asset" as const })),
      ...snapshot.fonts.map(font => ({ sha256: font.sha256, kind: "font" as const })),
    ];
  }
}
