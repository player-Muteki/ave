/**
 * Portable projects.
 *
 * A portable project is a snapshot, a manifest of the resources it references,
 * and optionally the resources themselves. It exists so a work can move between
 * workstations without carrying the workstation's paths.
 *
 * Importing one trusts nothing in it. Paths inside a package are never used to
 * reach the filesystem, a declared size is only a hint, and every resource is
 * verified against its content hash before anything is linked. A package that
 * lies about any of these is refused rather than partially imported.
 */
import { z } from "zod";
import { canonicalBytes, parseSnapshot, type Snapshot } from "@ave/project-model";
import { sha256Bytes, type ContentAddressedStore } from "@ave/cas";
import { editorFailure } from "@ave/contracts";
import { ManifestEntrySchema, type ManifestEntry } from "./migrate.js";

export const PortablePackageSchema = z.strictObject({
  format: z.literal("ave-portable"),
  packageVersion: z.literal(1),
  /** The snapshot, as canonical JSON text so its bytes survive transport. */
  snapshot: z.string().min(1),
  /** Every resource the snapshot references. */
  manifest: z.array(ManifestEntrySchema).max(65536),
  /**
   * Resource payloads, keyed by content hash. A package may omit them, in which
   * case the importer relinks to resources it already has.
   */
  resources: z.array(z.strictObject({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: z.string().min(1).max(128),
    /** Base64 of the resource bytes. */
    data: z.string(),
  })).max(65536).default([]),
});

export type PortablePackage = z.infer<typeof PortablePackageSchema>;

export interface ImportReport {
  readonly snapshot: Snapshot;
  /** Resources that were present in the package and verified. */
  readonly imported: readonly string[];
  /** Resources the package did not carry, which must be relinked by hash. */
  readonly missing: readonly string[];
  /** Resources that were present but failed verification. */
  readonly rejected: readonly { sha256: string; reason: string }[];
}

const MAX_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RESOURCE_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Read an object by content hash alone.
 *
 * The store's `has` and `verifyBlob` require a declared size to match exactly,
 * which a portable package cannot supply: it names a resource by hash. Reading
 * the bytes and hashing them is the only check that works without a declared
 * size, and it is the check that matters.
 */
async function readByHash(cas: ContentAddressedStore, sha256: string): Promise<Buffer | null> {
  const path = cas.pathFor({ sha256 });
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return null;
  return sha256Bytes(bytes) === sha256 ? bytes : null;
}

/** Whether the store already holds an object with exactly this content. */
async function presentByHash(cas: ContentAddressedStore, sha256: string): Promise<boolean> {
  return (await readByHash(cas, sha256)) !== null;
}

/** Build a package from a snapshot and whatever resources the store has. */
export async function exportPortable(
  cas: ContentAddressedStore,
  snapshot: Snapshot,
  options: { includeResources?: boolean } = {},
): Promise<PortablePackage> {
  const manifest: ManifestEntry[] = [
    ...snapshot.assets.map(asset => ({
      sha256: asset.sha256,
      bytes: "0",
      mediaType: "application/octet-stream",
      kind: "asset" as const,
    })),
    ...snapshot.fonts.map(font => ({
      sha256: font.sha256,
      bytes: "0",
      mediaType: "font/ttf",
      kind: "font" as const,
    })),
  ];
  const resources: PortablePackage["resources"] = [];
  for (const entry of manifest) {
    const bytes = await readByHash(cas, entry.sha256);
    if (!bytes) continue;
    entry.bytes = bytes.byteLength.toString();
    if (!options.includeResources) continue;
    resources.push({
      sha256: entry.sha256,
      mediaType: entry.mediaType,
      data: bytes.toString("base64"),
    });
  }
  return {
    format: "ave-portable",
    packageVersion: 1,
    snapshot: new TextDecoder().decode(canonicalBytes(snapshot)),
    manifest,
    resources,
  };
}

/**
 * Import a package.
 *
 * Nothing in the package is trusted. The snapshot is parsed under the same
 * rules as any other, each resource is verified against its own hash, and a
 * resource whose bytes do not match is reported rather than linked. A package
 * that carries no resources is valid: the caller relinks to content it already
 * has, still by hash.
 */
export async function importPortable(
  cas: ContentAddressedStore,
  input: unknown,
): Promise<ImportReport> {
  if (typeof input === "string") {
    if (input.length > MAX_PACKAGE_BYTES) {
      editorFailure("RESOURCE_EXHAUSTED", "便携工程包过大");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(input);
    } catch {
      editorFailure("SCHEMA_UNSUPPORTED", "便携工程包不是有效的 JSON");
    }
    return importPortable(cas, decoded);
  }
  const parsed = PortablePackageSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    editorFailure("SCHEMA_UNSUPPORTED", `便携工程包无效：${issue?.message ?? "结构不符"}`);
  }
  const pkg = parsed.data;

  // The snapshot is held to the ordinary portability rules, so a package is
  // not a way around them.
  const snapshot = parseSnapshot(pkg.snapshot);

  const declared = new Set(pkg.manifest.map(entry => entry.sha256));
  const required = new Set([
    ...snapshot.assets.map(asset => asset.sha256),
    ...snapshot.fonts.map(font => font.sha256),
  ]);
  // A manifest that omits a referenced resource is incomplete, not optional:
  // relinking needs to know what to look for.
  for (const sha256 of required) {
    if (!declared.has(sha256)) {
      editorFailure("SCHEMA_UNSUPPORTED", `资源清单缺少快照引用的资源 ${sha256}`);
    }
  }

  const imported: string[] = [];
  const rejected: { sha256: string; reason: string }[] = [];
  for (const resource of pkg.resources) {
    if (!declared.has(resource.sha256)) {
      // A payload the manifest does not list is not part of this project.
      rejected.push({ sha256: resource.sha256, reason: "资源不在清单中" });
      continue;
    }
    const bytes = Buffer.from(resource.data, "base64");
    // The declared size is a hint. The actual bytes decide.
    const entry = pkg.manifest.find(item => item.sha256 === resource.sha256)!;
    if (entry.bytes !== "0" && entry.bytes !== bytes.byteLength.toString()) {
      rejected.push({
        sha256: resource.sha256,
        reason: `声明大小 ${entry.bytes} 与实际 ${bytes.byteLength.toString()} 不符`,
      });
      continue;
    }
    if (bytes.byteLength > MAX_RESOURCE_BYTES) {
      rejected.push({ sha256: resource.sha256, reason: "资源超过大小上限" });
      continue;
    }
    if (sha256Bytes(bytes) !== resource.sha256) {
      rejected.push({ sha256: resource.sha256, reason: "内容哈希与声明不符" });
      continue;
    }
    await cas.putBytes(bytes, resource.mediaType);
    imported.push(resource.sha256);
  }

  const present = new Set(imported);
  const missing: string[] = [];
  for (const sha256 of required) {
    if (present.has(sha256)) continue;
    // It may already be in the store from another project, still by hash.
    if (await presentByHash(cas, sha256)) continue;
    missing.push(sha256);
  }

  if (rejected.length) {
    editorFailure(
      "ARTIFACT_HASH_MISMATCH",
      `便携工程包中有 ${rejected.length} 个资源未通过校验：` +
        rejected.map(item => `${item.sha256.slice(0, 12)}（${item.reason}）`).join("、"),
    );
  }

  return { snapshot, imported, missing, rejected };
}

/**
 * Verify that every resource a snapshot references is present and matches its
 * hash. Relinking a project means running this before anything is rendered.
 */
export async function verifyResources(
  cas: ContentAddressedStore,
  snapshot: Snapshot,
): Promise<{ verified: string[]; missing: string[] }> {
  const verified: string[] = [];
  const missing: string[] = [];
  for (const sha256 of [
    ...snapshot.assets.map(asset => asset.sha256),
    ...snapshot.fonts.map(font => font.sha256),
  ]) {
    if (await presentByHash(cas, sha256)) verified.push(sha256);
    else missing.push(sha256);
  }
  return { verified, missing };
}
