import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { plan } from "@ave/ave-engine";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { NativeProjectService } from "../src/native/service.js";

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-native-export-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function snapshot() {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25] }],
    fonts: [],
    sequence: {
      id: "seq", size: [160, 90], fps: [25, 1], audioRate: 48000,
      tracks: [{
        id: "main", kind: "linked-av",
        clips: [{ id: "take", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }],
      }],
    },
    constraints: [], annotations: [],
  });
}

async function harness() {
  const cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const db = new DatabaseSync(join(root, "ave.sqlite"));
  const service = new NativeProjectService(db, cas, root);
  const source = snapshot();
  const indexes = new Map([["A", PresentationIndex.of(
    Array.from({ length: 50 }, (_, frame) => ({ pts: BigInt(frame), duration: 1n })),
    Ratio.reduced(1, 25),
  )]]);
  // The request/approval tests exercise the service state machine, not media
  // decoding. The independently compiled plan below uses this same index.
  Object.assign(service, {
    resolveSources: async () => ({
      sources: new Map(), geometry: new Map(), indexes, assetRates: new Map(),
    }),
  });
  const created = await service.create({ name: "export", snapshot: source });
  return { service, db, created, source, indexes };
}

function expectedPlan(source: ReturnType<typeof snapshot>, indexes: Map<string, PresentationIndex>, quality = 80, burnCaptions = true) {
  return plan(source, {
    range: { start: 0n, end: 50n },
    profile: { kind: "master", width: 160, height: 90, fps: [25, 1] },
    encoding: { kind: "h264", quality, audio: "aac" },
    indexes,
    burnCaptions,
  });
}

describe("P2-02 native export approval binding", () => {
  it("binds the pending approval to the actual compiled plan digest", async () => {
    const { service, db, created, source, indexes } = await harness();
    try {
      const pending = await service.requestExport({
        project: created.project.id,
        revision: created.head.id,
        requestId: "plan-binding",
        format: "h264",
        quality: 80,
        burnCaptions: true,
      });
      expect(pending.planDigest).toBe(expectedPlan(source, indexes).digest);
      expect(pending.planDigest).not.toBe(created.head.contentHash);
    } finally {
      await service.drain();
      db.close();
    }
  });

  it("replays an expired id but accepts an explicit new request id", async () => {
    const { service, db, created } = await harness();
    vi.useFakeTimers();
    try {
      const base = {
        project: created.project.id, revision: created.head.id,
        format: "h264" as const, burnCaptions: false, requestId: "expiring",
      };
      const first = await service.requestExport(base);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(await service.requestExport(base)).toEqual(first);
      await expect(service.approveExport({
        project: created.project.id, digest: first.digest, allow: true,
      })).rejects.toMatchObject({ code: "APPROVAL_EXPIRED" });

      const renewal = { ...base, requestId: `${base.requestId}:${first.digest}` };
      const renewed = await service.requestExport(renewal);
      expect(renewed.digest).not.toBe(first.digest);
      expect(renewed.expiresAt).toBeGreaterThan(first.expiresAt);
      expect(await service.requestExport(renewal)).toEqual(renewed);
    } finally {
      vi.useRealTimers();
      await service.drain();
      db.close();
    }
  });
});
