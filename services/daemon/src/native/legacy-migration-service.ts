/**
 * Running a legacy migration for a project the daemon already holds.
 *
 * The migration is addressed by the legacy project's own identifiers. A
 * caller never names a file: the daemon resolves the revision it already
 * stores, checks the bytes against the hash that revision recorded, and reads
 * the media out of the content-addressed store. A path a caller supplied
 * would let it point the migration at a project the daemon does not manage.
 *
 * Nothing is written into the legacy project. The migration produces a new
 * native project, and the legacy revision stays exactly as it was.
 */
import { readFile } from "node:fs/promises";
import { editorFailure } from "@ave/contracts";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import type { Asset } from "@ave/contracts";
import { probeAsset } from "../media.js";
import { analyseLegacy, type MigrationReport } from "./legacy-report.js";
import { migrateLegacy, type MigrateResult, type PrerenderedClip } from "./legacy-execute.js";

/** How the legacy project is addressed, without any filesystem path. */
export interface LegacyRevisionSource {
  /** The revision's document bytes, read by the daemon. */
  readonly document: Uint8Array;
  /** The hash the legacy revision recorded for that document. */
  readonly hash: string;
  /** The media as the legacy revision recorded it, for a backup. */
  readonly legacyAssets: readonly Asset[];
  /**
   * The media the revision references, already verified against the content
   * store and probed for what the native model needs. Registering belongs to
   * whoever reads the revision, because only that side can check the stored
   * content against the hash the revision recorded.
   */
  readonly assets: readonly {
    id: string;
    sha256: string;
    /** The legacy item number this asset is bound to. */
    legacyItem: number;
    videoTimeBase: readonly [number, number];
    audioRate?: number;
    /**
     * How many channels the sound carries.
     *
     * The native mix depends on it: a mono source is heard on both sides and a
     * stereo source keeps its sides. A project that did not record it would
     * fold a stereo source into one channel, which is a different sound from
     * the one the legacy project had.
     */
    audioChannels?: number;
  }[];
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** A positive ratio in lowest terms, as the snapshot requires. */
function reduced(num: number, den: number): [number, number] {
  if (num <= 0 || den <= 0) editorFailure("INVALID_ARGUMENT", "素材时基必须是正数");
  const divisor = gcd(num, den);
  return [num / divisor, den / divisor];
}

/**
 * Read the document a legacy revision points at and check it.
 *
 * The bytes must still hash to what the revision recorded, so a project that
 * was changed outside the daemon is refused rather than migrated from whatever
 * is on disk now.
 */
export async function readLegacyDocument(source: LegacyRevisionSource): Promise<Uint8Array> {
  if (sha256Bytes(source.document) !== source.hash) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "旧工程文件已丢失或被外部修改");
  }
  return source.document;
}

/** The report for a legacy revision, produced from a copy. */
export function reportFor(source: LegacyRevisionSource): MigrationReport {
  const document = source.document;
  return analyseLegacy(document, sha256Bytes(document));
}

/**
 * Migrate a legacy revision into a native snapshot.
 *
 * The document is checked against the hash the revision recorded, then the
 * migration runs over the media the reader already registered. The result
 * carries the frame counts and cut points the plan requires a migration to
 * compare.
 */
export async function migrateRevision(
  source: LegacyRevisionSource,
  prerendered?: readonly PrerenderedClip[],
): Promise<MigrateResult> {
  const document = await readLegacyDocument(source);
  return migrateLegacy({
    document, sourceSha256: source.hash, assets: source.assets,
    ...(prerendered ? { prerendered } : {}),
  });
}

/**
 * Read the legacy media a revision references, out of the content store.
 *
 * A legacy asset names a path; a native one names content. The link between
 * them is the asset the legacy revision already recorded: its blob hash is
 * what the native project will reference, and the probe tells the native model
 * what time base that content has. The original file is never opened, so
 * registering cannot modify it.
 */
export async function readLegacyAssets(
  cas: ContentAddressedStore,
  assets: readonly Asset[],
): Promise<LegacyRevisionSource["assets"][number][]> {
  const registered = [];
  for (const asset of assets) {
    // The stored content must still be the content the revision recorded.
    if (!await cas.verifyBlob(asset.source)) {
      editorFailure("ARTIFACT_HASH_MISMATCH", `素材 ${asset.name} 已丢失、被修改或指向其他文件`);
    }
    const file = cas.pathFor(asset.source);
    const { info } = await probeAsset(file);
    if (!info.video) {
      // A native clip places pictures; an asset with no picture cannot be one.
      continue;
    }
    if (!info.timeBase) {
      editorFailure("INVALID_ARGUMENT", `素材 ${asset.name} 没有视频时基，无法登记`);
    }
    const sound = info.streams.find(stream => stream.type === "audio");
    registered.push({
      id: asset.id,
      sha256: asset.source.sha256,
      legacyItem: asset.item,
      videoTimeBase: reduced(info.timeBase.num, info.timeBase.den),
      ...(info.audio && info.sampleRate > 0 ? { audioRate: info.sampleRate } : {}),
      ...(sound?.channels ? { audioChannels: sound.channels } : {}),
    });
  }
  return registered;
}

/** Read a revision's document bytes. */
export async function documentOf(file: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(file));
}
