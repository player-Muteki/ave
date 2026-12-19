/**
 * Portable projects.
 *
 * A portable project is a snapshot, a manifest of the resources it references,
 * and optionally the resources themselves. It exists so a work can move between
 * workstations without carrying the workstation's paths.
 *
 * The JSON manifest is small and contains no resource payloads. Resource bytes
 * cross this module as bounded async chunks: export and import never assemble a
 * whole media file or a Base64 copy in memory. A transport can therefore map
 * each chunk to a file, a network body, or another content-addressed store
 * without changing the portability rules.
 *
 * Importing one trusts nothing in it. Paths inside a package are never used to
 * reach the filesystem, a declared size is only a hint, and every resource is
 * verified against its content hash before anything is linked. A package that
 * lies about any of these is refused rather than partially imported.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { canonicalBytes, parseSnapshot, type Snapshot } from "@ave/project-model";
import type { ContentAddressedStore } from "@ave/cas";
import { editorFailure, type BlobRef } from "@ave/contracts";
import { ManifestEntrySchema, type ManifestEntry } from "./migrate.js";

const PORTABLE_CHUNK_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const MAX_RESOURCE_BYTES = 4n * 1024n * 1024n * 1024n;

export const PortableResourceSchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaType: z.string().min(1).max(128),
  /** Advisory only; the importer counts and hashes the actual stream. */
  bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
});

export const PortablePackageSchema = z.strictObject({
  format: z.literal("ave-portable"),
  packageVersion: z.literal(1),
  /** The snapshot, as canonical JSON text so its bytes survive transport. */
  snapshot: z.string().min(1),
  /** Every resource the snapshot references. */
  manifest: z.array(ManifestEntrySchema).max(65536),
  /**
   * Descriptors for resource streams carried alongside this manifest. Payload
   * bytes are supplied separately through PortableImportOptions.readResource.
   */
  resources: z.array(PortableResourceSchema).max(65536).default([]),
});

export type PortableResource = z.infer<typeof PortableResourceSchema>;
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

export interface PortableExportOptions {
  includeResources?: boolean;
  /**
   * Consume and durably stage one resource. The callback must not publish the
   * resource until the async iterator finishes; a hash or size failure throws
   * from the iterator. Export verifies that the iterator was fully consumed.
   */
  writeResource?: (
    resource: PortableResource,
    contents: AsyncGenerator<Uint8Array, void, undefined>,
  ) => Promise<void>;
}

export interface PortableImportOptions {
  /** Open the payload named by a descriptor, yielding bounded byte chunks. */
  readResource?: (
    resource: PortableResource,
  ) => AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>;
}

/** Return a verified CAS reference without allocating the object's bytes. */
async function storedRef(
  cas: ContentAddressedStore,
  sha256: string,
  mediaType: string,
): Promise<BlobRef | null> {
  const info = await lstat(cas.pathFor({ sha256 }), { bigint: true }).catch(() => null);
  if (!info?.isFile()) return null;
  if (info.size > MAX_RESOURCE_BYTES) {
    editorFailure("RESOURCE_EXHAUSTED", "便携工程资源超过大小上限");
  }
  const ref: BlobRef = { sha256, bytes: info.size.toString(), mediaType };
  // verifyBlob hashes through a stream and also rejects replaced, writable or
  // non-regular objects. A damaged object is treated as missing, never linked.
  return await cas.verifyBlob(ref) ? ref : null;
}

/** Whether the store already holds an object with exactly this content. */
async function presentByHash(cas: ContentAddressedStore, sha256: string): Promise<boolean> {
  return (await storedRef(cas, sha256, "application/octet-stream")) !== null;
}

function streamStored(
  cas: ContentAddressedStore,
  ref: BlobRef,
  verified: () => void,
): AsyncGenerator<Uint8Array, void, undefined> {
  return (async function* () {
    const digest = createHash("sha256");
    const size = BigInt(ref.bytes);
    let offset = 0n;
    while (offset < size) {
      const length = size - offset > BigInt(PORTABLE_CHUNK_BYTES)
        ? BigInt(PORTABLE_CHUNK_BYTES)
        : size - offset;
      const bytes = await cas.readChunk(ref, offset, length);
      if (!bytes.length || BigInt(bytes.length) > length) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "便携工程资源读取长度不符");
      }
      digest.update(bytes);
      offset += BigInt(bytes.length);
      yield bytes;
    }
    if (offset !== size || digest.digest("hex") !== ref.sha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "便携工程资源内容哈希与声明不符");
    }
    verified();
  })();
}

/** Build a manifest and optionally stream every available resource to a sink. */
export async function exportPortable(
  cas: ContentAddressedStore,
  snapshot: Snapshot,
  options: PortableExportOptions = {},
): Promise<PortablePackage> {
  if (options.includeResources && !options.writeResource) {
    editorFailure("INVALID_ARGUMENT", "导出资源必须提供流式写入目标");
  }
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
  const resources: PortableResource[] = [];
  for (const entry of manifest) {
    const ref = await storedRef(cas, entry.sha256, entry.mediaType);
    if (!ref) continue;
    entry.bytes = ref.bytes;
    if (!options.includeResources) continue;
    const resource: PortableResource = {
      sha256: entry.sha256,
      mediaType: entry.mediaType,
      bytes: ref.bytes,
    };
    let verified = false;
    const contents = streamStored(cas, ref, () => { verified = true; });
    try {
      await options.writeResource!(resource, contents);
      if (!verified) {
        editorFailure("INTERNAL", "资源写入目标没有消费完整内容流");
      }
    } finally {
      await contents.return(undefined);
    }
    resources.push(resource);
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
 * Import a manifest and stream any carried resources through CAS staging.
 * Nothing in the package is trusted. The snapshot is parsed under the ordinary
 * portability rules, each resource is counted and hashed as it arrives, and a
 * resource whose bytes do not match is reported rather than linked.
 */
export async function importPortable(
  cas: ContentAddressedStore,
  input: unknown,
  options: PortableImportOptions = {},
): Promise<ImportReport> {
  if (typeof input === "string") {
    if (Buffer.byteLength(input, "utf8") > MAX_MANIFEST_BYTES) {
      editorFailure("RESOURCE_EXHAUSTED", "便携工程清单过大");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(input);
    } catch {
      editorFailure("SCHEMA_UNSUPPORTED", "便携工程包不是有效的 JSON");
    }
    return importPortable(cas, decoded, options);
  }
  const parsed = PortablePackageSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    editorFailure("SCHEMA_UNSUPPORTED", `便携工程包无效：${issue?.message ?? "结构不符"}`);
  }
  const pkg = parsed.data;
  if (pkg.resources.length && !options.readResource) {
    editorFailure("INVALID_ARGUMENT", "导入资源必须提供流式读取来源");
  }

  // The snapshot is held to the ordinary portability rules, so a package is
  // not a way around them.
  const snapshot = parseSnapshot(pkg.snapshot);

  const manifestByHash = new Map<string, ManifestEntry>();
  for (const entry of pkg.manifest) {
    if (manifestByHash.has(entry.sha256)) {
      editorFailure("SCHEMA_UNSUPPORTED", `资源清单重复声明 ${entry.sha256}`);
    }
    manifestByHash.set(entry.sha256, entry);
  }
  const declared = new Set(manifestByHash.keys());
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
  const seen = new Set<string>();
  for (const resource of pkg.resources) {
    const entry = manifestByHash.get(resource.sha256);
    if (!entry) {
      rejected.push({ sha256: resource.sha256, reason: "资源不在清单中" });
      continue;
    }
    if (seen.has(resource.sha256)) {
      rejected.push({ sha256: resource.sha256, reason: "资源重复出现" });
      continue;
    }
    seen.add(resource.sha256);
    if (entry.mediaType !== resource.mediaType) {
      rejected.push({ sha256: resource.sha256, reason: "资源类型与清单不符" });
      continue;
    }

    const upload = randomUUID();
    const digest = createHash("sha256");
    let offset = 0n;
    let reason: string | undefined;
    try {
      const contents = await options.readResource!(resource);
      for await (const chunk of contents) {
        if (!(chunk instanceof Uint8Array) || !chunk.length || chunk.length > PORTABLE_CHUNK_BYTES) {
          editorFailure("RANGE_NOT_SATISFIABLE", "便携工程资源分块大小无效");
        }
        offset += BigInt(chunk.length);
        if (offset > MAX_RESOURCE_BYTES) {
          editorFailure("RESOURCE_EXHAUSTED", "资源超过大小上限");
        }
        digest.update(chunk);
        await cas.writeUploadChunk(upload, offset - BigInt(chunk.length), chunk);
      }
      const actual = offset.toString();
      if ((entry.bytes !== "0" && entry.bytes !== actual) ||
          (resource.bytes !== "0" && resource.bytes !== actual)) {
        reason = `声明大小与实际 ${actual} 不符`;
      } else if (digest.digest("hex") !== resource.sha256) {
        reason = "内容哈希与声明不符";
      } else if (offset === 0n) {
        const ref = await cas.putBytes(new Uint8Array(), resource.mediaType);
        if (ref.sha256 !== resource.sha256) reason = "内容哈希与声明不符";
        else imported.push(resource.sha256);
      } else {
        await cas.commitUpload(upload, resource.sha256, actual, resource.mediaType);
        imported.push(resource.sha256);
      }
    } finally {
      await cas.removeTemporaryUpload(upload);
    }
    if (reason) rejected.push({ sha256: resource.sha256, reason });
  }

  if (rejected.length) {
    editorFailure(
      "ARTIFACT_HASH_MISMATCH",
      `便携工程包中有 ${rejected.length} 个资源未通过校验：` +
        rejected.map(item => `${item.sha256.slice(0, 12)}（${item.reason}）`).join("、"),
    );
  }

  const present = new Set(imported);
  const missing: string[] = [];
  for (const sha256 of required) {
    if (present.has(sha256)) continue;
    // It may already be in the store from another project, still by hash.
    if (await presentByHash(cas, sha256)) continue;
    missing.push(sha256);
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
