/**
 * The desktop bridge decides what a call from the review frame means.
 *
 * The frame speaks protocol version 3, so it may call a native method as well
 * as a version 2 one. What it may not call is anything that moves bytes or
 * writes a legacy project from the renderer: those go through the desktop's own
 * file and cut actions, which keep paths in the main process.
 *
 * The rule is a pure function so it can be checked without starting Electron.
 */
import { describe, expect, it, vi } from "vitest";
import { routeCall } from "../src/bridge.js";

function transport() {
  return { call: vi.fn().mockResolvedValue("ok"), login: vi.fn().mockResolvedValue("logged in") };
}

describe("the bridge routes a call to the registry it belongs to", () => {
  it("sends a native method through, parsed by the version 3 registry", async () => {
    const t = transport();
    await routeCall("native.project.list", { offset: 0 }, t);
    expect(t.call).toHaveBeenCalledWith("native.project.list", { offset: 0 });
  });

  it("parses a native method's parameters before they leave the bridge", async () => {
    const t = transport();
    // A native method's contract is strict: an unknown field is refused here
    // rather than reaching the daemon.
    expect(() => routeCall("native.project.get", { project: "not-a-uuid" }, t)).toThrow();
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses a version 2 method instead of falling through", async () => {
    const t = transport();
    expect(() => routeCall("project.list", { offset: 0 }, t)).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
    expect(t.call).not.toHaveBeenCalled();
  });

  it("keeps the login on the desktop's own path", async () => {
    const t = transport();
    await routeCall("model.login", { method: "browser" }, t);
    expect(t.login).toHaveBeenCalledWith({ method: "browser" });
    expect(t.call).not.toHaveBeenCalled();
  });
});

describe("the bridge refuses what the renderer must not do", () => {
  for (const method of [
    "project.run", "cut.enter", "cut.save", "cut.discard",
    "upload.begin", "upload.chunk", "download.chunk", "voice.transcribe",
    "notification.subscribe", "not.a.method",
  ]) {
    it(`refuses ${method}`, async () => {
      const t = transport();
      expect(() => routeCall(method, {}, t)).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
      expect(t.call).not.toHaveBeenCalled();
      expect(t.login).not.toHaveBeenCalled();
    });
  }

  for (const method of [
    "native.media.begin", "native.media.chunk", "native.media.finish", "native.media.abort",
    "native.preview.download", "native.export.download",
  ]) {
    it(`keeps ${method} in the main-process transfer path`, async () => {
      const t = transport();
      expect(() => routeCall(method, {}, t)).toThrowError(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
      expect(t.call).not.toHaveBeenCalled();
    });
  }

  it("refuses a native method that does not exist", async () => {
    const t = transport();
    expect(() => routeCall("native.not.a.method", {}, t)).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
    expect(t.call).not.toHaveBeenCalled();
  });
});
