import { describe, expect, it } from "vitest";
import {
  nativeV4Operations, nativeV4Permitted,
} from "../src/index.js";

describe("native v4 operation payloads", () => {
  it("rejects an operation that is not typed", () => {
    const edit = nativeV4Operations["native.project.edit"];
    for (const operations of [
      [{ op: "timeline.razor", clipId: "x", atFrame: 1 }],
      [{ id: "clip.delete", clipId: "x" }],
      [{ op: "clip.delete" }],
      "not an array",
    ]) {
      expect(edit.input.safeParse({
        project: crypto.randomUUID(), requestId: "r",
        baseRevision: crypto.randomUUID(), expectedVersion: 1, operations,
      }).success, JSON.stringify(operations)).toBe(false);
    }
  });

  it("accepts a well-formed native edit", () => {
    const edit = nativeV4Operations["native.project.edit"];
    const parsed = edit.input.safeParse({
      project: crypto.randomUUID(), requestId: "edit-103",
      baseRevision: crypto.randomUUID(), expectedVersion: 17,
      label: "分割并移动字幕",
      operations: [
        { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
        { op: "caption.move", cueId: "line-8", frames: [68, 96] },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses a frame range that is empty or inverted", () => {
    const edit = nativeV4Operations["native.project.edit"];
    for (const frames of [[10, 10], [20, 10]]) {
      expect(edit.input.safeParse({
        project: crypto.randomUUID(), requestId: "r",
        baseRevision: crypto.randomUUID(), expectedVersion: 1,
        operations: [{ op: "caption.move", cueId: "line-8", frames }],
      }).success).toBe(false);
    }
  });

  it("bounds native export downloads and keeps them away from viewers", () => {
    const method = nativeV4Operations["native.export.download"];
    const valid = {
      project: crypto.randomUUID(), digest: "a".repeat(64), offset: 0, length: 4096,
    };
    expect(method.input.safeParse(valid).success).toBe(true);
    for (const wrong of [
      { ...valid, digest: "not-a-digest" }, { ...valid, offset: -1 },
      { ...valid, length: 0 }, { ...valid, length: 256 * 1024 + 1 },
      { ...valid, path: "/tmp/delivery.mp4" }, { ...valid, role: "owner" },
    ]) {
      expect(method.input.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
    }
    expect(nativeV4Permitted("viewer", "native.export.download")).toBe(false);
    expect(nativeV4Permitted("operator", "native.export.download")).toBe(true);
    expect(nativeV4Permitted("owner", "native.export.download")).toBe(true);
  });
});
