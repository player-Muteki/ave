import { describe, expect, it } from "vitest";
import { nativeExportRequest, newRequestId } from "../src/native-export.js";

const project = { id: "project-a", revision: { id: "revision-a" } };

describe("native export requests", () => {
  it("binds the request to the displayed revision and explicit id", () => {
    expect(nativeExportRequest(project, {
      format: "h264", quality: 80, burnCaptions: true, requestId: "request-a",
    })).toEqual({
      project: "project-a", revision: "revision-a", format: "h264",
      quality: 80, burnCaptions: true, requestId: "request-a",
    });
  });

  it("limits PNG to one frame and keeps audio-only requests free of video options", () => {
    expect(nativeExportRequest(project, {
      format: "png", frame: 7, requestId: "request-png",
    })).toMatchObject({ range: [7, 8], burnCaptions: true });
    expect(nativeExportRequest(project, {
      format: "wav", quality: 80, burnCaptions: true, requestId: "request-wav",
    })).toEqual({
      project: "project-a", revision: "revision-a", format: "wav",
      burnCaptions: false, requestId: "request-wav",
    });
  });

  it("rejects invalid parameters before registering anything", () => {
    for (const input of [
      { format: "xyz", requestId: "a" },
      { format: "h264", quality: 101, requestId: "a" },
      { format: "png", frame: -1, requestId: "a" },
      { format: "h264", quality: 80, requestId: "" },
    ]) expect(() => nativeExportRequest(project, input)).toThrow();
  });

  it("uses the platform UUID generator for idempotency keys", () => {
    expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
