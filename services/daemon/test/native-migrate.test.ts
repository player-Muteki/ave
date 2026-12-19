/**
 * P1 migration and portability.
 *
 * Only schema version 1 exists, so the built-in registry has no step to run.
 * The machinery is exercised with a synthetic registry, because a code path
 * that has never run is a code path nobody has verified.
 */
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { canonicalBytes, parseSnapshot, type Snapshot } from "@ave/project-model";
import {
  canMigrate,
  declaredVersion,
  importPortable,
  exportPortable,
  migrate,
  readableVersions,
  verifyResources,
  verifySteps,
  type MigrationStep,
  type PortableResource,
  type StepRegistry,
} from "../src/native/index.js";

const SHA = "a".repeat(64);
const FONT = "b".repeat(64);

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-portable-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function snapshot() {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [{ id: "font", sha256: FONT }],
    sequence: {
      id: "seq-1",
      size: [1920, 1080],
      fps: [25, 1],
      audioRate: 48000,
      tracks: [{
        id: "main-av",
        kind: "linked-av",
        clips: [{ id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] }],
      }],
    },
    constraints: [],
    annotations: [],
  };
}

/** A synthetic two-step registry, so the machinery is actually exercised. */
function syntheticRegistry(): StepRegistry {
  const toTwo: MigrationStep = {
    from: 1,
    to: 2,
    apply: value => ({ ...(value as object), schemaVersion: 2, migrated: true }),
    sample: { input: { schemaVersion: 1 }, outputHash: "" },
  };
  const toThree: MigrationStep = {
    from: 2,
    to: 3,
    apply: value => ({ ...(value as object), schemaVersion: 3 }),
    sample: { input: { schemaVersion: 2 }, outputHash: "" },
  };
  toTwo.sample.outputHash = sha256Bytes(canonicalBytes(toTwo.apply(toTwo.sample.input)));
  toThree.sample.outputHash = sha256Bytes(canonicalBytes(toThree.apply(toThree.sample.input)));
  return [toTwo, toThree];
}

describe("declared version", () => {
  it("reads the version a snapshot claims", () => {
    expect(declaredVersion({ schemaVersion: 1 })).toBe(1);
  });

  it("refuses a value with no recognisable version", () => {
    for (const value of [{}, { schemaVersion: "1" }, { schemaVersion: 0 }, { schemaVersion: 1.5 }, [], null, "x"]) {
      expect(() => declaredVersion(value)).toThrowError(
        expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }),
      );
    }
  });
});

describe("migration", () => {
  it("returns a version 1 snapshot unchanged", () => {
    const result = migrate(snapshot());
    expect(result.from).toBe(1);
    expect(result.to).toBe(1);
    expect(result.steps).toHaveLength(0);
    expect(result.snapshot!.sequence.tracks).toHaveLength(1);
  });

  it("applies each step in order and records the hash produced at each one", () => {
    const registry = syntheticRegistry();
    const result = migrate({ ...snapshot(), schemaVersion: 1 }, registry, 3);
    expect(result.to).toBe(3);
    // A synthetic version has no parser here, so the value is returned as is.
    expect(result.snapshot).toBeUndefined();
    expect(declaredVersion(result.value)).toBe(3);
    expect(result.steps.map(s => [s.from, s.to])).toEqual([[1, 2], [2, 3]]);
    // Every step produced a real content hash.
    for (const step of result.steps) expect(step.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("never modifies the input", () => {
    const input = { ...snapshot(), schemaVersion: 1 };
    const before = JSON.stringify(input);
    migrate(input, syntheticRegistry(), 3);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("refuses a version higher than this build supports", () => {
    expect(() => migrate({ ...snapshot(), schemaVersion: 99 }))
      .toThrowError(expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }));
    expect(canMigrate({ ...snapshot(), schemaVersion: 99 })).toBe(false);
  });

  it("refuses a version with no step to reach the target", () => {
    // A registry that can go 1 -> 2 but has nothing from 2 onwards.
    const partial = syntheticRegistry().slice(0, 1);
    expect(() => migrate({ ...snapshot(), schemaVersion: 2 }, partial, 3))
      .toThrowError(expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }));
    expect(canMigrate({ ...snapshot(), schemaVersion: 2 }, partial, 3)).toBe(false);
  });

  it("refuses a step whose output disagrees with its own sample", () => {
    const registry = syntheticRegistry();
    // Break the step after its sample was recorded.
    const broken: MigrationStep = { ...registry[0]!, apply: value => ({ ...(value as object), schemaVersion: 2, migrated: false }) };
    expect(() => verifySteps([broken, registry[1]!]))
      .toThrowError(expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }));
  });

  it("accepts a step that agrees with its sample", () => {
    expect(() => verifySteps(syntheticRegistry())).not.toThrow();
  });

  it("an interrupted migration can be resumed from the version it reached", () => {
    const registry = syntheticRegistry();
    // A migration that stops after its first step has produced a version 2
    // value. Running it again from there finishes the job.
    const toTwo = registry.slice(0, 1);
    const partial = migrate({ ...snapshot(), schemaVersion: 1 }, toTwo, 2);
    expect(partial.to).toBe(2);
    expect(partial.steps).toHaveLength(1);

    const resumed = migrate(partial.value, registry, 3);
    expect(resumed.from).toBe(2);
    expect(resumed.to).toBe(3);
    expect(resumed.steps).toHaveLength(1);
    // The resumed result equals an uninterrupted run, so an interruption does
    // not change what the project becomes.
    const direct = migrate({ ...snapshot(), schemaVersion: 1 }, registry, 3);
    expect(canonicalBytes(resumed.value as never)).toEqual(canonicalBytes(direct.value as never));
  });

  it("reports which versions it can read", () => {
    expect(readableVersions()).toEqual([1]);
    expect(readableVersions(syntheticRegistry()).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("resumes from the version a value already reached", () => {
    const registry = syntheticRegistry();
    // From version 1 the registry applies both steps.
    const first = migrate({ ...snapshot(), schemaVersion: 1 }, registry, 3);
    expect(first.from).toBe(1);
    expect(first.to).toBe(3);
    expect(first.steps).toHaveLength(2);
    // A value already at the registry's end needs no step at all.
    const resumed = migrate({ ...snapshot(), schemaVersion: 3 }, registry, 3);
    expect(resumed.steps).toHaveLength(0);
    expect(resumed.to).toBe(3);

    // Resuming is idempotent: migrating the migrated value again applies no
    // step and leaves it byte-identical, so an interrupted migration can be
    // run again without drifting.
    const again = migrate(first.value, registry, 3);
    expect(again.steps).toHaveLength(0);
    expect(canonicalBytes(again.value as never)).toEqual(canonicalBytes(first.value as never));
  });

  it("refuses a registry that cannot reach the target", () => {
    // A registry that stops at version 2 cannot reach this build's version,
    // so migrating is refused rather than half-done.
    const partial = syntheticRegistry().slice(0, 1);
    expect(() => migrate({ ...snapshot(), schemaVersion: 1 }, partial))
      .toThrowError(expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }));
    expect(canMigrate({ ...snapshot(), schemaVersion: 1 }, partial)).toBe(false);
    // The same registry is fine when the target is what it actually reaches.
    expect(canMigrate({ ...snapshot(), schemaVersion: 1 }, partial, 2)).toBe(true);
  });
});

async function exportPackage(
  source: Snapshot,
  includeResources = true,
  observe?: (chunk: Uint8Array) => void,
) {
  const directory = await mkdtemp(join(root, "package-"));
  directories.push(directory);
  const pkg = await exportPortable(cas, source, {
    includeResources,
    ...(includeResources ? {
      writeResource: async (resource: PortableResource, contents: AsyncGenerator<Uint8Array, void, undefined>) => {
        const handle = await open(join(directory, resource.sha256), "wx", 0o600);
        try {
          for await (const chunk of contents) {
            observe?.(chunk);
            await handle.writeFile(chunk);
          }
        } finally {
          await handle.close();
        }
      },
    } : {}),
  });
  return { pkg, directory };
}

function directoryReader(directory: string, observe?: (chunk: Uint8Array) => void) {
  return async (resource: PortableResource) => (async function* () {
    const handle = await open(join(directory, resource.sha256), "r");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        const chunk = Buffer.from(buffer.subarray(0, bytesRead));
        observe?.(chunk);
        yield chunk;
      }
    } finally {
      await handle.close();
    }
  })();
}

function payloadReader(payload: Uint8Array) {
  return async () => (async function* () {
    for (let offset = 0; offset < payload.length; offset += 5) {
      yield payload.subarray(offset, Math.min(payload.length, offset + 5));
    }
  })();
}

function descriptor(sha256: string, payload: Uint8Array, mediaType = "application/octet-stream") {
  return { sha256, mediaType, bytes: String(payload.byteLength) };
}

describe("portable packages", () => {
  it("round-trips a snapshot with its resources", async () => {
    const bytes = Buffer.from("asset bytes");
    await cas.putBytes(bytes, "application/octet-stream");
    const assetHash = sha256Bytes(bytes);
    const fontBytes = Buffer.from("font bytes");
    await cas.putBytes(fontBytes, "font/ttf");
    const fontHash = sha256Bytes(fontBytes);

    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: assetHash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [{ id: "font", sha256: fontHash }],
    });
    const { pkg, directory } = await exportPackage(source);
    expect(pkg.format).toBe("ave-portable");
    expect(pkg.resources).toHaveLength(2);
    expect(JSON.stringify(pkg)).not.toContain("\"data\"");

    // Import into a different store through bounded file chunks.
    const other = new ContentAddressedStore(join(root, "other"));
    await other.initialize();
    const report = await importPortable(other, JSON.stringify(pkg), {
      readResource: directoryReader(directory),
    });
    expect(report.imported).toHaveLength(2);
    expect(report.missing).toHaveLength(0);
    expect(report.snapshot.sequence.tracks).toHaveLength(1);
    // The imported resources verify against their hashes.
    const verified = await verifyResources(other, report.snapshot);
    expect(verified.missing).toHaveLength(0);
    expect(verified.verified).toHaveLength(2);
  });

  it("reports resources the package does not carry, for relinking", async () => {
    const source = parseSnapshot(snapshot());
    // Nothing is in the store, so a package without payloads is valid but
    // incomplete: the caller must relink by hash.
    const pkg = await exportPortable(cas, source);
    expect(pkg.resources).toHaveLength(0);
    const report = await importPortable(cas, JSON.stringify(pkg));
    expect(report.imported).toHaveLength(0);
    expect(report.missing).toEqual([SHA, FONT].sort());
  });

  it("refuses a payload whose content does not match its declared hash", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    const payload = Buffer.from("not the asset");
    const tampered = {
      ...pkg,
      resources: [descriptor(SHA, payload)],
      manifest: pkg.manifest.map(entry => (entry.sha256 === SHA ? { ...entry, bytes: "0" } : entry)),
    };
    await expect(importPortable(cas, tampered, { readResource: payloadReader(payload) })).rejects.toMatchObject({
      code: "ARTIFACT_HASH_MISMATCH",
    });
  });

  it("refuses a payload whose declared size lies about the actual bytes", async () => {
    const bytes = Buffer.from("asset bytes");
    const hash = sha256Bytes(bytes);
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    const pkg = await exportPortable(cas, source);
    const tampered = {
      ...pkg,
      manifest: pkg.manifest.map(entry => (entry.sha256 === hash ? { ...entry, bytes: "999" } : entry)),
      resources: [descriptor(hash, bytes)],
    };
    await expect(importPortable(cas, tampered, { readResource: payloadReader(bytes) })).rejects.toMatchObject({
      code: "ARTIFACT_HASH_MISMATCH",
    });
  });

  it("refuses a payload the manifest does not list", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    const payload = Buffer.from("stowaway");
    const tampered = {
      ...pkg,
      resources: [descriptor("c".repeat(64), payload)],
    };
    await expect(importPortable(cas, tampered, { readResource: payloadReader(payload) })).rejects.toMatchObject({
      code: "ARTIFACT_HASH_MISMATCH",
    });
  });

  it("refuses a manifest that omits a resource the snapshot references", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    const tampered = { ...pkg, manifest: pkg.manifest.filter(entry => entry.sha256 !== FONT) };
    await expect(importPortable(cas, tampered)).rejects.toMatchObject({
      code: "SCHEMA_UNSUPPORTED",
    });
  });

  it("refuses ambiguous duplicate manifest entries", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    const tampered = { ...pkg, manifest: [...pkg.manifest, pkg.manifest[0]!] };
    await expect(importPortable(cas, tampered)).rejects.toMatchObject({
      code: "SCHEMA_UNSUPPORTED",
    });
  });

  it("refuses a package whose snapshot carries a host path", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    // Replace the snapshot text with one that names a host path.
    const hostile = JSON.parse(pkg.snapshot);
    hostile.assets[0].sourcePath = "/home/user/movies/a.mov";
    const tampered = { ...pkg, snapshot: JSON.stringify(hostile) };
    await expect(importPortable(cas, tampered)).rejects.toMatchObject({
      code: "SCHEMA_UNSUPPORTED",
    });
  });

  it("refuses a package whose snapshot is not a valid project", async () => {
    const source = parseSnapshot(snapshot());
    const pkg = await exportPortable(cas, source);
    const broken = JSON.parse(pkg.snapshot);
    broken.sequence.fps = [50, 2];
    await expect(importPortable(cas, { ...pkg, snapshot: JSON.stringify(broken) }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses a package that is not a package", async () => {
    for (const value of [{}, { format: "ave-portable" }, [], "not json", null]) {
      await expect(importPortable(cas, value)).rejects.toMatchObject({
        code: "SCHEMA_UNSUPPORTED",
      });
    }
  });

  it("relinks to a resource the store already holds, by hash", async () => {
    const bytes = Buffer.from("already here");
    const hash = sha256Bytes(bytes);
    await cas.putBytes(bytes, "application/octet-stream");
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    // The package carries no payload, but the store already has the content.
    const pkg = await exportPortable(cas, source, { includeResources: false });
    const report = await importPortable(cas, JSON.stringify(pkg));
    expect(report.imported).toHaveLength(0);
    expect(report.missing).toHaveLength(0);
    const verified = await verifyResources(cas, report.snapshot);
    expect(verified.verified).toEqual([hash]);
  });

  it("reports a resource that was replaced after import", async () => {
    const bytes = Buffer.from("original");
    const hash = sha256Bytes(bytes);
    await cas.putBytes(bytes, "application/octet-stream");
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    expect((await verifyResources(cas, source)).verified).toEqual([hash]);
    // Replace the stored object with different bytes of the same length.
    const { chmod, writeFile } = await import("node:fs/promises");
    const path = cas.pathFor({ sha256: hash });
    await chmod(path, 0o600);
    await writeFile(path, Buffer.from("replaced"));
    const after = await verifyResources(cas, source);
    expect(after.missing).toEqual([hash]);
  });

  it("streams both directions in bounded chunks without a Base64 payload", async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 17, 0x5a);
    const hash = sha256Bytes(bytes);
    await cas.putBytes(bytes, "application/octet-stream");
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    let maxExportChunk = 0;
    const { pkg, directory } = await exportPackage(source, true, chunk => {
      maxExportChunk = Math.max(maxExportChunk, chunk.length);
    });
    expect(maxExportChunk).toBeGreaterThan(0);
    expect(maxExportChunk).toBeLessThanOrEqual(256 * 1024);
    expect(pkg.resources).toEqual([descriptor(hash, bytes)]);

    const other = new ContentAddressedStore(join(root, "streamed"));
    await other.initialize();
    let maxImportChunk = 0;
    const report = await importPortable(other, pkg, {
      readResource: directoryReader(directory, chunk => {
        maxImportChunk = Math.max(maxImportChunk, chunk.length);
      }),
    });
    expect(maxImportChunk).toBeGreaterThan(0);
    expect(maxImportChunk).toBeLessThanOrEqual(64 * 1024);
    expect(report.imported).toEqual([hash]);
    expect((await verifyResources(other, source)).missing).toEqual([]);
  });

  it("requires explicit stream endpoints instead of silently buffering payloads", async () => {
    const bytes = Buffer.from("asset bytes");
    const hash = sha256Bytes(bytes);
    await cas.putBytes(bytes, "application/octet-stream");
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    await expect(exportPortable(cas, source, { includeResources: true })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    const { pkg } = await exportPackage(source);
    await expect(importPortable(cas, pkg)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses an oversized input chunk before writing it", async () => {
    const payload = Buffer.alloc(256 * 1024 + 1, 0x31);
    const hash = sha256Bytes(payload);
    const source = parseSnapshot({
      ...snapshot(),
      assets: [{ id: "A", sha256: hash, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
    });
    const pkg = await exportPortable(cas, source);
    const tampered = { ...pkg, resources: [descriptor(hash, payload)] };
    const readResource = async () => (async function* () { yield payload; })();
    await expect(importPortable(cas, tampered, { readResource })).rejects.toMatchObject({
      code: "RANGE_NOT_SATISFIABLE",
    });
  });
});
