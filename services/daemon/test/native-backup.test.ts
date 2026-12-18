/**
 * P7: the backup taken before a migration.
 *
 * The plan requires an older application to be able to open the legacy project
 * from a backup taken before the migration. These checks use a real content
 * store and a real file, because a backup that is only asserted to exist is not
 * a way back.
 */
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { backupLegacyProject } from "../src/native/legacy-backup.js";

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-backup-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A real media file in the content store, and the asset a revision records. */
async function media(name: string, item = 1) {
  const file = join(root, name);
  // Distinct bytes per file, so two assets never share a content hash.
  await writeFile(file, `bytes of ${name} at item ${item}`);
  const blob = await cas.importFile(file, "video/mp4");
  return {
    id: blob.sha256.slice(0, 8), item, name,
    source: blob,
    info: {
      format: "mov", duration: 1, frames: 1, width: 16, height: 16, fps: null,
      video: true, audio: false, sampleRate: 0, streams: [],
    },
  };
}

describe("a backup taken before a migration", () => {
  it("holds the document that was read, and it still hashes to what was migrated", async () => {
    const document = new TextEncoder().encode(JSON.stringify({ format: "filmcraft.project" }));
    const taken = await backupLegacyProject({
      root, project: "p1", revision: "r1",
      document, hash: sha256Bytes(document), assets: [], cas,
    });
    const written = new Uint8Array(await readFile(join(taken.directory, "project.fcproj")));
    // The backup is the document the migration read, not a copy of something else.
    expect(sha256Bytes(written)).toBe(sha256Bytes(document));
    expect(taken.document.length).toBe(document.length);
    // It lives beside the projects, not inside the one being migrated, and it is
    // named for the content it holds so a later migration cannot overwrite it.
    expect(taken.directory).toBe(join(root, "backups", "p1", "r1", sha256Bytes(document)));
  });

  it("puts every media file where the document says it is", async () => {
    // The legacy engine takes a relative media path from the document's own
    // folder. A backup that renamed or relocated the media would open with
    // every clip offline, which is not a way back at all.
    const a = await media("a.mp4", 1);
    const b = await media("b.mp4", 2);
    const document = new TextEncoder().encode(JSON.stringify({
      format: "filmcraft.project",
      project: { items: {
        "1": { id: 1, kind: { Media: { media: { File: { path: "media/a.mp4" } } } } },
        "2": { id: 2, kind: { Media: { media: { File: { path: "b.mp4" } } } } },
      } },
    }));
    const taken = await backupLegacyProject({
      root, project: "p2", revision: "r2",
      document, hash: sha256Bytes(document), assets: [a, b], cas,
    });
    expect(taken.media).toBe(2);
    // Each file sits at the path the document names, relative to the document.
    const first = await readFile(join(taken.directory, "media", "a.mp4"));
    const second = await readFile(join(taken.directory, "b.mp4"));
    expect(sha256Bytes(new Uint8Array(first))).toBe(a.source.sha256);
    expect(sha256Bytes(new Uint8Array(second))).toBe(b.source.sha256);
    // Linking keeps one copy of the content rather than two.
    const info = await stat(join(taken.directory, "media", "a.mp4"));
    expect(info.nlink).toBeGreaterThan(1);
  });

  it("refuses when the document does not say where an asset is", async () => {
    // A backup that guesses a layout would open with media missing, which looks
    // like a way back and is not one.
    const asset = await media("unknown.mp4");
    const document = new TextEncoder().encode(JSON.stringify({
      format: "filmcraft.project", project: { items: {} },
    }));
    await expect(backupLegacyProject({
      root, project: "p7", revision: "r7",
      document, hash: sha256Bytes(document), assets: [asset], cas,
    })).rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("refuses a host path the backup folder cannot reproduce", async () => {
    const asset = await media("absolute.mp4");
    const document = new TextEncoder().encode(JSON.stringify({
      format: "filmcraft.project",
      project: { items: { "1": { id: 1, kind: { Media: { media: { File: { path: "/elsewhere/absolute.mp4" } } } } } } },
    }));
    await expect(backupLegacyProject({
      root, project: "p8", revision: "r8",
      document, hash: sha256Bytes(document), assets: [asset], cas,
    })).rejects.toMatchObject({ code: "NEEDS_RECONCILIATION" });
  });

  it("keeps the first backup when the same revision is migrated again with other content", async () => {
    const first = new TextEncoder().encode(JSON.stringify({ format: "filmcraft.project", v: 1 }));
    const second = new TextEncoder().encode(JSON.stringify({ format: "filmcraft.project", v: 2 }));
    const one = await backupLegacyProject({
      root, project: "p5", revision: "r5",
      document: first, hash: sha256Bytes(first), assets: [], cas,
    });
    const two = await backupLegacyProject({
      root, project: "p5", revision: "r5",
      document: second, hash: sha256Bytes(second), assets: [], cas,
    });
    // Two different contents, two different backups: the way back to the first
    // state still exists after the second migration.
    expect(two.directory).not.toBe(one.directory);
    const kept = new Uint8Array(await readFile(join(one.directory, "project.fcproj")));
    expect(sha256Bytes(kept)).toBe(sha256Bytes(first));
  });

  it("reuses a backup that already holds the same content", async () => {
    const document = new TextEncoder().encode("{}");
    const one = await backupLegacyProject({
      root, project: "p6", revision: "r6",
      document, hash: sha256Bytes(document), assets: [], cas,
    });
    const two = await backupLegacyProject({
      root, project: "p6", revision: "r6",
      document, hash: sha256Bytes(document), assets: [], cas,
    });
    // The same content is the same backup: rewriting it would only risk
    // replacing a good copy with a damaged one.
    expect(two.directory).toBe(one.directory);
    const kept = new Uint8Array(await readFile(join(one.directory, "project.fcproj")));
    expect(sha256Bytes(kept)).toBe(sha256Bytes(document));
  });

  it("refuses when the document does not match the hash the revision recorded", async () => {
    // A backup that does not match what was migrated is not a way back.
    const document = new TextEncoder().encode("{}");
    await expect(backupLegacyProject({
      root, project: "p3", revision: "r3",
      document, hash: "b".repeat(64), assets: [], cas,
    })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("refuses when a media file the revision recorded is not in the store", async () => {
    // A stored object is read-only, so the way a revision's media goes wrong is
    // that the store no longer holds it. A backup that claimed to hold it would
    // be a way back that does not exist.
    const asset = await media("missing.mp4");
    const absent = { ...asset, source: { ...asset.source, sha256: "c".repeat(64) } };
    const document = new TextEncoder().encode("{}");
    await expect(backupLegacyProject({
      root, project: "p4", revision: "r4",
      document, hash: sha256Bytes(document), assets: [absent], cas,
    })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });
});
