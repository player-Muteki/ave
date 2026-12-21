import { describe, expect, it } from "vitest";
import {
  pixelweaveAssetForSha,
  pixelweaveCandidateBase,
  pixelweaveEvidenceText,
  pixelweaveLayerRequest,
  pixelweaveMediaRequest,
  pixelweaveNextOrder,
  pixelweaveObserveRequest,
  pixelweaveObserveView,
  pixelweavePrepareRequest,
} from "../src/native-pixelweave.js";

const SHA = "a".repeat(64);
const REFERENCE = "b".repeat(64);
const candidate = { id: "candidate-a", head: "revision-a", version: 2, status: "open" };

describe("Pixelweave panel requests", () => {
  it("binds every request to the displayed candidate version and head", () => {
    expect(pixelweaveCandidateBase("project-a", candidate, SHA)).toEqual({
      project: "project-a", candidate: "candidate-a", expectedVersion: 2,
      revision: "revision-a", sourceSha256: SHA,
    });
    expect(() => pixelweaveCandidateBase("project-a", { ...candidate, status: "discarded" }, SHA)).toThrow();
    expect(() => pixelweaveCandidateBase("project-a", { ...candidate, version: 0 }, SHA)).toThrow();
  });

  it("keeps observe read-only and bounded", () => {
    expect(pixelweaveObserveRequest("project-a", candidate, SHA, {
      crop: [1, 2, 32, 24], zoom: 2, sampleMetrics: true,
      includePixels: false, returnInlineImage: false,
    })).toMatchObject({
      expectedVersion: 2, revision: "revision-a",
      observe: { crop: [1, 2, 32, 24], zoom: 2, includePixels: false, returnInlineImage: false },
    });
    for (const view of [
      { includePixels: true }, { returnInlineImage: true }, { pixels: [] },
      { crop: [0, 0, 0, 10] }, { zoom: 5 }, { sampleMetrics: "yes" },
    ]) expect(() => pixelweaveObserveView(view)).toThrow();
  });

  it("builds one verified vector prepare batch and rejects unsupported changes", () => {
    const request = pixelweavePrepareRequest({
      projectId: "project-a", candidate, sourceSha256: SHA, requestId: "request-a",
      bounds: { x: 1, y: 2, width: 32, height: 24 },
      protect: { x: 0, y: 0, width: 0, height: 0 },
      frames: [0, 100], trackId: "graphics", intent: "  添加标记  ",
      changes: [{ id: "v1", kind: "vector", guide: {
        svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"/>", opacity: 0.5,
        featherPx: 2, matchCamera: true, path: "/host/secret",
      } }],
      precision: "srgb8-derived",
    });
    expect(request).toMatchObject({
      expectedVersion: 2, revision: "revision-a", requestId: "request-a", frame: 0,
      frames: [0, 100], trackId: "graphics", intent: "添加标记", precision: "srgb8-derived",
    });
    expect(request.changes[0].guide).toEqual({
      svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"/>", opacity: 0.5,
      featherPx: 2, matchCamera: true,
    });
    expect(JSON.stringify(request)).not.toContain("/host/secret");
    const base = {
      projectId: "project-a", candidate, sourceSha256: SHA, requestId: "request-a",
      bounds: { x: 0, y: 0, width: 32, height: 24 }, protect: { x: 0, y: 0, width: 0, height: 0 },
      frames: [0, 100], trackId: "graphics", intent: "标记",
      changes: [{ id: "v1", kind: "vector", guide: { svg: "<svg/>", opacity: 1 } }],
    };
    for (const patch of [
      { frame: 1 }, { frames: [2, 2] }, { trackId: "../graphics" }, { intent: " " },
      { precision: "native" }, { changes: [] },
      { changes: [{ id: "v1", kind: "mesh", guide: { svg: "<svg/>", opacity: 1 } }] },
      { changes: [{ id: "v1", kind: "vector", guide: { svg: "<svg/>", opacity: 2 } }] },
      { changes: [{ id: "v1", kind: "vector", guide: { svg: "<svg/>", opacity: 1, featherPx: 33 } }] },
      { changes: [{ id: "v1", kind: "vector", guide: { svg: "<svg/>", opacity: 1, matchCamera: "yes" } }] },
    ]) expect(() => pixelweavePrepareRequest({ ...base, ...patch })).toThrow();
  });

  it("requires an independent reference for render and never accepts a path", () => {
    expect(pixelweaveMediaRequest("convert", {
      projectId: "project-a", candidate, sourceSha256: SHA, requestId: "request-a",
    })).not.toHaveProperty("referenceSha256");
    expect(pixelweaveMediaRequest("render", {
      projectId: "project-a", candidate, sourceSha256: SHA,
      referenceSha256: REFERENCE, requestId: "request-a",
    })).toMatchObject({ referenceSha256: REFERENCE, expectedVersion: 2, revision: "revision-a" });
    expect(() => pixelweaveMediaRequest("render", {
      projectId: "project-a", candidate, sourceSha256: SHA, requestId: "request-a",
    })).toThrow();
    expect(() => pixelweaveMediaRequest("convert", {
      projectId: "project-a", candidate, sourceSha256: "/tmp/source.png", requestId: "request-a",
    })).toThrow();
  });

  it("places only a sized PNG result as an explicit candidate operation", () => {
    const current = { ...candidate, head: "revision-b", version: 3 };
    expect(pixelweaveLayerRequest({
      projectId: "project-a", candidate: current, assetId: "pw-render-a", trackId: "graphics",
      frames: [0, 100], size: [64, 48], order: 7, requestId: "request-a",
    })).toEqual({
      project: "project-a", candidate: "candidate-a", expectedVersion: 3,
      requestId: "request-a", label: "PixelWeave 图层",
      operations: [{
        op: "layer.place", layerId: "pw-ui-request-a", trackId: "graphics", frames: [0, 100], order: 7,
        assetId: "pw-render-a", sourceRevision: "revision-b", sourceFrame: 0,
        sourceBounds: [0, 0, 64, 48],
      }],
    });
    expect(() => pixelweaveLayerRequest({
      projectId: "project-a", candidate: current, assetId: "pw-render-a", trackId: "graphics",
      frames: [0, 100], size: [1025, 48], order: 7, requestId: "request-a",
    })).toThrow();
    expect(pixelweaveNextOrder({ sequence: { tracks: [
      { kind: "graphic", layers: [{ order: 0 }, { order: 2 }] },
      { kind: "graphic", layers: [{ order: 4 }] },
    ] } })).toBe(5);
    const snapshot = { assets: [{ id: "asset-a", sha256: SHA }] };
    expect(pixelweaveAssetForSha(snapshot, SHA).id).toBe("asset-a");
    expect(() => pixelweaveAssetForSha(snapshot, REFERENCE)).toThrow();
  });

  it("bounds evidence display without claiming truncation is the whole report", () => {
    expect(pixelweaveEvidenceText({ status: "ok" })).toContain("status");
    const text = pixelweaveEvidenceText({ data: "x".repeat(30000) });
    expect(text.length).toBeLessThan(20100);
    expect(text).toContain("仅显示前 20000 字符");
  });
});
