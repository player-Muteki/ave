import { describe, expect, it, vi } from "vitest";
import { nativePreviewRange, renderNativePreview } from "../src/cut/native-preview.js";

const input = {
  projectId: "project-a", revision: "revision-a", frame: 49,
  format: "png" as const, fps: 25, durationFrames: 50, burnCaptions: false,
};

function result(overrides: Record<string, unknown> = {}) {
  return {
    id: "preview-a", project: "project-a", revision: "revision-a",
    blob: { mediaType: "image/png", sha256: "a".repeat(64), bytes: "12" },
    ...overrides,
  };
}

describe("native preview ranges", () => {
  it("renders one PNG at the exact last frame and binds the response revision", async () => {
    const call = vi.fn(async () => result());
    const urlFor = vi.fn(() => "ave://studio/native-preview/preview-a");
    const rendered = await renderNativePreview(call, urlFor, input);
    expect(call).toHaveBeenCalledWith("native.preview.render", {
      project: "project-a", revision: "revision-a", range: [49, 50],
      format: "png", burnCaptions: false,
    });
    expect(urlFor).toHaveBeenCalledWith({ project: "project-a", id: "preview-a" });
    expect(rendered).toMatchObject({ url: "ave://studio/native-preview/preview-a", range: [49, 50] });
  });

  it("clamps a short H.264 preview to the program end", () => {
    expect(nativePreviewRange(48, "h264", 25, 50)).toEqual([48, 50]);
    expect(nativePreviewRange(0, "h264", 30000 / 1001, 50)).toEqual([0, 30]);
  });

  it("refuses invalid frames and empty programs before calling the daemon", async () => {
    const call = vi.fn();
    for (const frame of [-1, 1.5, 50]) {
      await expect(renderNativePreview(call, vi.fn(), { ...input, frame })).rejects.toThrow();
    }
    await expect(renderNativePreview(call, vi.fn(), { ...input, durationFrames: 0 })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it("does not display a response for another revision or media type", async () => {
    const urlFor = vi.fn(() => "ave://studio/native-preview/wrong");
    for (const reply of [
      result({ revision: "revision-b" }),
      result({ blob: { mediaType: "video/mp4", sha256: "a".repeat(64), bytes: "12" } }),
    ]) {
      await expect(renderNativePreview(vi.fn(async () => reply), urlFor, input)).rejects.toThrow("修订不符");
    }
    expect(urlFor).not.toHaveBeenCalled();
  });
});
