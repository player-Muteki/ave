/**
 * A backup taken before a migration.
 *
 * The plan requires an older application to be able to open the legacy project
 * from a backup taken before the migration. The migration only reads the legacy
 * project, so nothing is lost today; but a backup is what makes that a
 * guarantee rather than an observation: after a migration the user has two
 * independent things, the project as it was and the native one.
 *
 * The backup holds the document bytes that were read and the media they
 * referenced, each verified against the hash the revision recorded. The media is
 * linked rather than copied, because the content store already holds it
 * immutably and a second copy would only be a second thing to keep honest.
 */
import { link, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { editorFailure } from "@ave/contracts";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import type { Asset } from "@ave/contracts";

export interface BackupOptions {
  /** Where the backup goes. It must be outside the legacy project's directory. */
  readonly root: string;
  readonly project: string;
  readonly revision: string;
  /** The document bytes the migration read. */
  readonly document: Uint8Array;
  /** The hash the legacy revision recorded for that document. */
  readonly hash: string;
  /** The media the revision referenced. */
  readonly assets: readonly Asset[];
  readonly cas: ContentAddressedStore;
}

export interface Backup {
  /** The directory that holds the backup. */
  readonly directory: string;
  /** The document, re-read from the backup. */
  readonly document: Uint8Array;
  /** How many media files were linked into it. */
  readonly media: number;
}

/**
 * Where the legacy document says an asset is, relative to the document.
 *
 * The document names a media item by a path, and the engine resolves it against
 * the document's own folder. A backup therefore has to reproduce that layout.
 */
function pathOf(document: Uint8Array, asset: Asset): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(document));
  } catch {
    return undefined;
  }
  const items = (parsed as { project?: { items?: Record<string, { id?: unknown; kind?: { Media?: { media?: { File?: { path?: unknown } } } } }> } })
    .project?.items;
  if (!items) return undefined;
  for (const item of Object.values(items)) {
    if (item.id !== asset.item) continue;
    const path = item.kind?.Media?.media?.File?.path;
    // A host path cannot be reproduced inside a backup folder.
    if (typeof path !== "string" || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
    return path;
  }
  return undefined;
}

/** How many media files an existing backup already holds. */
async function countMedia(media: string): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(media).catch(() => [])).length;
}

/**
 * Take the backup.
 *
 * The document is written and re-read, and the bytes must still hash to what
 * the revision recorded: a backup that does not match what was migrated is not
 * a backup.
 */
export async function backupLegacyProject(options: BackupOptions): Promise<Backup> {
  // The directory is named for the content it holds, not only for the revision
  // it came from. A revision whose document changed produces a different hash,
  // and a second migration of it must not overwrite the backup of what was
  // migrated the first time: that backup is the way back to that earlier state.
  const directory = join(options.root, "backups", options.project, options.revision, options.hash);
  await mkdir(directory, { recursive: true });
  const file = join(directory, "project.fcproj");
  const media = join(directory, "media");
  // An existing backup for the same content is the same backup; rewriting it
  // would only risk replacing a good copy with a damaged one.
  const existing = await readFile(file).catch(() => null);
  if (existing && sha256Bytes(new Uint8Array(existing)) === options.hash) {
    return { directory, document: new Uint8Array(existing), media: await countMedia(media) };
  }
  await writeFile(file, options.document);
  const written = new Uint8Array(await readFile(file));
  if (sha256Bytes(written) !== options.hash) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "迁移前备份与迁移所读的工程不一致");
  }

  await mkdir(media, { recursive: true });
  let count = 0;
  for (const asset of options.assets) {
    // The stored content must still be what the revision recorded before it is
    // linked into a backup that claims to hold it.
    if (!await options.cas.verifyBlob(asset.source)) {
      editorFailure("ARTIFACT_HASH_MISMATCH", `素材 ${asset.name} 已丢失、被修改或指向其他文件`);
    }
    // The legacy engine takes a relative media path from the document's own
    // folder. So the backup has to hold each file exactly where the document
    // says it is, under the name the document gives it; a backup that renamed
    // or relocated the media would open with every clip offline, which is not a
    // way back at all.
    const relative = pathOf(options.document, asset);
    if (!relative) {
      editorFailure(
        "NEEDS_RECONCILIATION",
        `无法从工程文档确定素材 ${asset.name} 的路径；备份必须按文档写的位置存放素材`,
      );
    }
    const target = join(directory, relative);
    await mkdir(dirname(target), { recursive: true });
    await link(options.cas.pathFor(asset.source), target).catch(error => {
      // A link that cannot be made means the backup would be incomplete, and an
      // incomplete backup is worse than none: it looks like a way back.
      editorFailure("ARTIFACT_HASH_MISMATCH", `无法把素材 ${asset.name} 纳入备份：${String(error.message)}`);
    });
    count++;
  }
  return { directory, document: written, media: count };
}
