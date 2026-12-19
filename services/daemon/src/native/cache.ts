/**
 * Render cache.
 *
 * A render is a pure function of its inputs: the plan, the resources the plan
 * references, the engine version and the output specification. The cache key
 * is all four together, so any one of them changing produces a different key
 * and an old result is never served for new inputs.
 *
 * The cache is derived data. Deleting it costs a re-render and nothing else,
 * which is what makes it safe to invalidate aggressively.
 *
 * It has its own directory rather than living in the content-addressed store:
 * a cache entry is keyed by what it was made from, not by what it contains, and
 * the two are different questions.
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sha256Bytes } from "@ave/cas";
import { canonicalBytes } from "@ave/project-model";
import type { ContentAddressedStore } from "@ave/cas";
import type { RenderPlan } from "@ave/ave-engine";
import type { BlobRef } from "@ave/contracts";
import type { AudioTailAdjustment } from "./execute.js";

const AudioAdjustmentSchema = z.strictObject({
  clipId: z.string().min(1).max(128),
  assetId: z.string().min(1).max(128),
  requestedSourceSamples: z.int().nonnegative(),
  availableSourceSamples: z.int().nonnegative(),
  paddedSourceSamples: z.int().nonnegative(),
  trimmedSourceSamples: z.int().nonnegative(),
});

export const CacheEntrySchema = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** Every resource the plan referenced, by content hash. */
  resources: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(65536),
  /** The engine that produced the result. A different engine may render differently. */
  engineVersion: z.string().min(1).max(64),
  /** The output specification, as a canonical string. */
  specification: z.string().min(1).max(4096),
  blob: z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
    mediaType: z.string().min(1).max(128),
  }),
  qa: z.strictObject({
    decodedFrames: z.int().nonnegative(),
    video: z.boolean(),
    audio: z.boolean(),
    duration: z.number().nonnegative(),
  }).optional(),
  /** Required so an older entry without tail evidence is re-rendered, not trusted. */
  audioAdjustments: z.array(AudioAdjustmentSchema),
  createdAt: z.int(),
});
export type CacheEntry = z.infer<typeof CacheEntrySchema>;

export interface CacheKeyInput {
  readonly plan: RenderPlan;
  readonly resources: readonly string[];
  readonly engineVersion: string;
  readonly specification: string;
}

/**
 * The key a render's result is stored under.
 *
 * The key covers the plan digest, the resources, the engine version and the
 * output specification. A resource whose content changed has a different hash,
 * so a stale result can never be served for it.
 */
export function cacheKey(input: CacheKeyInput): string {
  return sha256Bytes(canonicalBytes({
    planDigest: input.plan.digest,
    // Sorted, so the order resources were discovered in does not change the key.
    resources: [...input.resources].sort(),
    engineVersion: input.engineVersion,
    specification: input.specification,
  }));
}

const ENGINE_IDENTITY_FILES = [
  "package.json",
  "packages/ave-engine/package.json",
  "packages/project-model/package.json",
  "packages/ave-engine/src/apply.ts",
  "packages/ave-engine/src/plan.ts",
  "services/daemon/src/native/execute.ts",
  "services/daemon/src/native/deliver.ts",
  "research/upstream.json",
  "research/engines.json",
  ".tools/engines.json",
] as const;

/** Identify the code and locked tools that can affect a rendered result. */
export async function identifyRenderEngine(root: string): Promise<string> {
  const entries = await Promise.all(ENGINE_IDENTITY_FILES.map(async file => {
    const bytes = await readFile(join(root, file)).catch(() => null);
    return `${file}:${bytes ? sha256Bytes(bytes) : "missing"}`;
  }));
  return sha256Bytes(new TextEncoder().encode(entries.join("\n")));
}

export interface CacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly stored: number;
  /** Entries rejected because something they depend on had changed or broke. */
  readonly rejected: number;
}

export class RenderCache {
  private readonly stats = { hits: 0, misses: 0, stored: 0, rejected: 0 };

  constructor(
    private readonly directory: string,
    private readonly cas: ContentAddressedStore,
    private readonly engineVersion: string,
  ) {}

  get statistics(): CacheStats {
    return { ...this.stats };
  }

  private pathOf(key: string): string {
    return join(this.directory, key + ".json");
  }

  /** Whether a resource is still present with the content its hash names. */
  private async resourceIntact(sha256: string): Promise<boolean> {
    const path = this.cas.pathFor({ sha256 });
    const bytes = await readFile(path).catch(() => null);
    // A resource is identified by content, so hashing it is the only check
    // that works without a declared size.
    return !!bytes && sha256Bytes(bytes) === sha256;
  }

  /**
   * Look up a render.
   *
   * A hit must still verify. The stored bytes are checked against their hash,
   * and every resource the entry depends on must still be present with the
   * same content. An entry that fails either check is rejected rather than
   * served: a cache that hands back a result for inputs that changed is worse
   * than no cache at all.
   */
  async lookup(input: Omit<CacheKeyInput, "engineVersion">): Promise<CacheEntry | undefined> {
    const key = cacheKey({ ...input, engineVersion: this.engineVersion });
    const bytes = await readFile(this.pathOf(key)).catch(() => null);
    if (!bytes) {
      this.stats.misses++;
      return undefined;
    }
    let entry: CacheEntry;
    try {
      entry = CacheEntrySchema.parse(JSON.parse(bytes.toString("utf8")));
    } catch {
      // A malformed entry is discarded rather than trusted.
      this.stats.rejected++;
      return undefined;
    }
    if (entry.key !== key || entry.planDigest !== input.plan.digest ||
        entry.engineVersion !== this.engineVersion || entry.specification !== input.specification ||
        JSON.stringify(entry.resources) !== JSON.stringify([...input.resources].sort())) {
      this.stats.rejected++;
      return undefined;
    }
    // The stored result must still be the bytes it claims to be.
    if (!await this.resourceIntact(entry.blob.sha256)) {
      this.stats.rejected++;
      return undefined;
    }
    // Every resource the result depends on must still be intact. A resource
    // that was replaced or removed invalidates the entry.
    for (const sha256 of entry.resources) {
      if (!await this.resourceIntact(sha256)) {
        this.stats.rejected++;
        return undefined;
      }
    }
    this.stats.hits++;
    return entry;
  }

  /** Store a render under its key. */
  async store(
    input: Omit<CacheKeyInput, "engineVersion">,
    blob: BlobRef,
    qa?: CacheEntry["qa"],
    audioAdjustments: readonly AudioTailAdjustment[] = [],
  ): Promise<CacheEntry> {
    const key = cacheKey({ ...input, engineVersion: this.engineVersion });
    const entry: CacheEntry = {
      key,
      planDigest: input.plan.digest,
      resources: [...input.resources].sort(),
      engineVersion: this.engineVersion,
      specification: input.specification,
      blob,
      ...(qa ? { qa } : {}),
      audioAdjustments: [...audioAdjustments],
      createdAt: Date.now(),
    };
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(this.pathOf(key), JSON.stringify(entry), { mode: 0o600 });
    this.stats.stored++;
    return entry;
  }

  /** Remove every entry. The cache is derived data, so this costs a re-render. */
  async clear(): Promise<void> {
    for (const file of await readdir(this.directory).catch(() => [])) {
      if (file.endsWith(".json")) await rm(join(this.directory, file), { force: true });
    }
  }
}
