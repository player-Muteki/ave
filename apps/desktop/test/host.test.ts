import { it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host } from "../src/host.js";
import type { Connection } from "@ave/client-sdk";
import { EditorError } from "@ave/contracts";

it("keeps a pending Pi login cancellable across renderer reloads without publishing login details", async () => {
  const status = vi.fn();
  const host = new Host({ root: "unused", daemon: "unused", login: vi.fn(), status, event: vi.fn() });
  const catalog = { automatic: null, preferred: null, subscription: false, models: [] };
  let cancel!: () => void;
  const call = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => {
    cancel = () => reject(new EditorError("CANCELLED", "已取消登录"));
  })).mockResolvedValueOnce(catalog);
  vi.spyOn(host, "connection").mockReturnValue({ call } as unknown as Connection);
  const before = host.status;
  const pending = host.login({ method: "browser" });
  expect(host.status).toEqual({ ...before, signing: true });
  await expect(host.login({ method: "device_code" })).rejects.toMatchObject({ code: "WORKER_BUSY" });
  cancel();
  expect(await pending).toEqual(catalog);
  expect(status.mock.calls).toEqual([[{ ...before, signing: true }], [{ ...before, signing: false }]]);
  expect(call.mock.calls).toEqual([["model.login", { method: "browser" }], ["model.catalog", {}]]);
});

it("exposes status and events without authority and reconnects after a child exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-host-"));
  const status = vi.fn(), event = vi.fn();
  const host = new Host({
    root, daemon: "services/daemon/src/cli.ts", nodeArgs: ["--conditions=ave-source", "--import", "tsx"],
    login: vi.fn(), status, event,
  });
  onTestFinished(async () => { await host.stop(); await rm(root, { recursive: true, force: true }); });
  host.start();
  await vi.waitFor(() => expect(host.status.connected).toBe(true), { timeout: 15000 });
  const project = await host.connection().call("native.project.create", {
    name: "山路",
    snapshot: JSON.stringify({
      format: "ave", schemaVersion: 1, assets: [],
      fonts: [{ id: "font", sha256: "b".repeat(64) }],
      sequence: {
        id: "sequence", size: [160, 90], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "captions", kind: "caption", cues: [
          { id: "line-1", frames: [0, 1], text: "原生测试", fontId: "font" },
        ] }],
      },
      constraints: [], annotations: [],
    }),
  });
  await vi.waitFor(() => expect(event).toHaveBeenCalled());
  const token = host.connection().access.token;
  expect(JSON.stringify(status.mock.calls)).not.toContain(token);
  expect(JSON.stringify(event.mock.calls)).not.toContain(token);
  const generation = host.status.generation;
  process.kill(host.pid!, "SIGKILL");
  await vi.waitFor(() => {
    expect(host.status.generation).toBeGreaterThan(generation);
    expect(host.status.connected).toBe(true);
  }, { timeout: 15000 });
  expect(host.connection().access.token).not.toBe(token);
  expect(await host.connection().call("native.project.get", { project: project.id })).toEqual(project);
  await host.stop();
  expect(host.pid).toBeUndefined();
});
