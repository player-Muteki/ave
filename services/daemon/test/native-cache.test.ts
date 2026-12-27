/**
 * P6 batch 6C: the render cache.
 *
 * The plan names one thing that must block a pass: a cache that did not
 * invalidate when a resource changed. The key therefore covers every input,
 * and a hit is verified rather than trusted.
 */
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot, type FrameSpan } from "@ave/project-model";
import { plan, type RenderPlan } from "@ave/ave-engine";
import { RenderCache, cacheKey } from "../src/native/cache.js";
import { studio } from "./fixture.js";
import { registerMedia } from "../src/native/media-entry.js";
import { testClip } from "./media-fixture.js";

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let cache: RenderCache;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-cache-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  cache = new RenderCache(join(root, "cache"), cas, "engine-1");
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function unitIndex(frames: number): PresentationIndex {
  const spans: FrameSpan[] = [];
  for (let i = 0; i < frames; i++) spans.push({ pts: BigInt(i), duration: 1n });
  return PresentationIndex.of(spans, Ratio.reduced(1, 25));
}

function renderPlan(): RenderPlan {
  const snapshot = parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1", size: [160, 90], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 20], frames: [0, 20] }] }],
    },
    constraints: [],
    annotations: [],
  });
  return plan(snapshot, {
    profile: { kind: "preview", width: 160, height: 90, fps: [25, 1] },
    encoding: { kind: "h264", quality: 80, audio: "none" },
    indexes: new Map([["A", unitIndex(100)]]),
    burnCaptions: false,
  });
}

/** Put a resource in the store and return its content hash. */
async function resource(content: string): Promise<string> {
  const blob = await cas.putBytes(Buffer.from(content), "application/octet-stream");
  return blob.sha256;
}

async function result(content: string) {
  const blob = await cas.putBytes(Buffer.from(content), "video/mp4");
  return blob;
}

describe("the key covers every input", () => {
  it("changes when the plan changes", () => {
    const first = renderPlan();
    const second = { ...first, digest: "b".repeat(64) } as RenderPlan;
    expect(cacheKey({ plan: second, resources: [], engineVersion: "e", specification: "s" }))
      .not.toBe(cacheKey({ plan: first, resources: [], engineVersion: "e", specification: "s" }));
  });

  it("changes when a resource changes", () => {
    const first = renderPlan();
    const a = cacheKey({ plan: first, resources: ["a".repeat(64)], engineVersion: "e", specification: "s" });
    const b = cacheKey({ plan: first, resources: ["b".repeat(64)], engineVersion: "e", specification: "s" });
    expect(a).not.toBe(b);
  });

  it("changes when the engine changes", () => {
    const first = renderPlan();
    const a = cacheKey({ plan: first, resources: [], engineVersion: "e1", specification: "s" });
    const b = cacheKey({ plan: first, resources: [], engineVersion: "e2", specification: "s" });
    expect(a).not.toBe(b);
  });

  it("changes when the output specification changes", () => {
    const first = renderPlan();
    const a = cacheKey({ plan: first, resources: [], engineVersion: "e", specification: "proxy" });
    const b = cacheKey({ plan: first, resources: [], engineVersion: "e", specification: "master" });
    expect(a).not.toBe(b);
  });

  it("does not change with the order resources were discovered in", () => {
    const first = renderPlan();
    const a = cacheKey({ plan: first, resources: ["a".repeat(64), "b".repeat(64)], engineVersion: "e", specification: "s" });
    const b = cacheKey({ plan: first, resources: ["b".repeat(64), "a".repeat(64)], engineVersion: "e", specification: "s" });
    expect(a).toBe(b);
  });
});

describe("a hit is verified, not trusted", () => {
  it("serves a stored result when nothing changed", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    const hit = await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" });
    expect(hit?.blob.sha256).toBe(blob.sha256);
    expect(cache.statistics.hits).toBe(1);
  });

  it("misses when nothing was stored", async () => {
    const source = await resource("source bytes");
    const miss = await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" });
    expect(miss).toBeUndefined();
    expect(cache.statistics.misses).toBe(1);
  });

  it("rejects an entry when a resource it depends on changed", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    // The resource is replaced with different bytes under the same path.
    const path = cas.pathFor({ sha256: source });
    await chmod(path, 0o600);
    await writeFile(path, Buffer.from("different bytes"));
    const entry = await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" });
    // A cache that served this would hand back a result for inputs that changed.
    expect(entry).toBeUndefined();
    expect(cache.statistics.rejected).toBe(1);
  });

  it("rejects an entry when a resource it depends on is gone", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    await rm(cas.pathFor({ sha256: source }));
    expect(await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
  });

  it("rejects an entry whose stored result no longer matches its hash", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    const path = cas.pathFor({ sha256: blob.sha256 });
    await chmod(path, 0o600);
    await writeFile(path, Buffer.from("not the render"));
    expect(await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
  });

  it("rejects an entry whose file was corrupted", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    const entry = await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    const { writeFile: write } = await import("node:fs/promises");
    await write(join(root, "cache", entry.key + ".json"), "{ not json");
    expect(await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
    expect(cache.statistics.rejected).toBe(1);
  });

  it("rejects a legacy entry that has no audio-tail evidence", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    const entry = await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    const { readFile, writeFile: write } = await import("node:fs/promises");
    const file = join(root, "cache", entry.key + ".json");
    const legacy = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    delete legacy.audioAdjustments;
    await write(file, JSON.stringify(legacy));
    expect(await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
    expect(cache.statistics.rejected).toBe(1);
  });
});

describe("the cache is derived data", () => {
  it("a different engine does not read another engine's entries", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    const other = new RenderCache(join(root, "cache"), cas, "engine-2");
    // A different engine may render differently, so its result is not this one.
    expect(await other.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
  });

  it("clearing it costs a re-render and nothing else", async () => {
    const source = await resource("source bytes");
    const blob = await result("rendered");
    await cache.store({ plan: renderPlan(), resources: [source], specification: "proxy" }, blob);
    await cache.clear();
    expect(await cache.lookup({ plan: renderPlan(), resources: [source], specification: "proxy" })).toBeUndefined();
    // The resource itself is untouched: only the derived entry was removed.
    const bytes = await (await import("node:fs/promises")).readFile(cas.pathFor({ sha256: source }));
    expect(sha256Bytes(bytes)).toBe(source);
  });
});

describe("the production Studio cache", () => {
  it("P6-04 renders once, hits once and reauthorizes the hit", async () => {
    const s = await studio();
    const asset = await registerMedia(s.cas, await testClip(s.root), { id: "A", mediaType: "video/mp4" });
    expect(asset.videoTimeBase).toEqual([1, 24000]);
    const view = await s.native.create({
      name: "生产缓存",
      snapshot: {
        format: "ave", schemaVersion: 1,
        assets: [{
          id: "A", sha256: asset.sha256, videoTimeBase: asset.videoTimeBase,
          audioRate: asset.audioRate, geometry: asset.geometry,
        }],
        fonts: [],
        sequence: {
          id: "seq", size: [320, 180], fps: [24000, 1001], audioRate: 48000,
          tracks: [{
            id: "main", kind: "linked-av",
            // One 24000/1001 output frame is exactly 1001 ticks at 1/24000.
            // Time-base conversion is not a 1001x user retime.
            clips: [{ id: "take", assetId: "A", sourcePts: [0, 1001], frames: [0, 1] }],
          }],
        },
        constraints: [], annotations: [],
      },
    });
    const deliver = async (requestId: string, authorize?: () => void) => {
      const pending = await s.native.requestExport({
        project: view.project.id, revision: view.head.id, format: "h264", burnCaptions: false, requestId,
      });
      return s.native.approveExport({
        project: view.project.id, digest: pending.digest, allow: true,
        ...(authorize ? { authorize } : {}),
      });
    };

    const first = await deliver("cache-1");
    expect(first?.qa.decodedFrames).toBe(1);
    expect(s.native.renderCacheStatistics).toMatchObject({ hits: 0, misses: 1, stored: 1 });
    let checks = 0;
    const second = await deliver("cache-2", () => { checks += 1; });
    expect(second?.blob.sha256).toBe(first?.blob.sha256);
    expect(first?.audioAdjustments.length).toBeGreaterThan(0);
    expect(second?.audioAdjustments).toEqual(first?.audioAdjustments);
    expect(s.native.renderCacheStatistics).toMatchObject({ hits: 1, misses: 1, stored: 1 });
    // Check at approval, after the cache lookup, and again before publication.
    expect(checks).toBe(3);
  }, 180_000);
});
