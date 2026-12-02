import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AveClient } from "@ave/client-sdk";
import {
  ALLOWED_IPC_CHANNELS,
  buildDesktopWindowOptions,
  isAllowedIpcChannel,
  launchDesktopDaemon,
  registerDesktopBridge,
  type LaunchedDaemon,
} from "../src/index.js";

const tempDirs: string[] = [];
const daemons: LaunchedDaemon[] = [];

afterEach(async () => {
  while (daemons.length) {
    await daemons.pop()!.stop().catch(() => {});
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@ave/desktop security & daemon launcher", () => {
  it("enforces contextIsolation=true, nodeIntegration=false, sandbox=true and narrow IPC bridge", async () => {
    const opts = buildDesktopWindowOptions("/tmp/preload.js");
    expect(opts.webPreferences.contextIsolation).toBe(true);
    expect(opts.webPreferences.nodeIntegration).toBe(false);
    expect(opts.webPreferences.sandbox).toBe(true);
    expect(opts.webPreferences.webSecurity).toBe(true);
    expect(opts.webPreferences.allowRunningInsecureContent).toBe(false);

    expect(isAllowedIpcChannel("ave:get-daemon-config")).toBe(true);
    expect(isAllowedIpcChannel("ave:pick-source-file")).toBe(true);
    expect(isAllowedIpcChannel("ave:exec-shell")).toBe(false);
    expect(ALLOWED_IPC_CHANNELS).toContain("ave:account-plan");
    expect(isAllowedIpcChannel("ave:account-token")).toBe(false);

    const exposed: Record<string, Record<string, () => Promise<unknown>>> = {};
    const invoked: string[] = [];
    registerDesktopBridge(
      {
        exposeInMainWorld: (key, api) => {
          exposed[key] = api as Record<string, () => Promise<unknown>>;
        },
      },
      {
        invoke: async (channel) => {
          invoked.push(channel);
          return { ok: true };
        },
      },
    );
    await exposed.aveDesktop!.getDaemonConfig!();
    await exposed.aveDesktop!.pickSourceFile!();
    expect(invoked).toEqual(["ave:get-daemon-config", "ave:pick-source-file"]);
  });

  it("spawns real native AVE daemon child process on isolated AVE_HOME and answers WebSocket RPC", async () => {
    const aveHome = await mkdtemp(path.join(os.tmpdir(), "ave-desktop-home-"));
    tempDirs.push(aveHome);

    const daemon = await launchDesktopDaemon({ aveHome });
    daemons.push(daemon);
    expect(daemon.pid).toBeGreaterThan(0);
    expect(daemon.aveHome).toBe(aveHome);

    const res = await fetch(daemon.healthUrl);
    expect(res.ok).toBe(true);

    const client = new AveClient({
      url: daemon.wsUrl,
      auth: { kind: "localOwner", token: daemon.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    const principal = await client.connect();
    expect(principal.role).toBe("owner");
    const caps = await client.getCapabilities();
    expect(caps.features).toContain("deterministic-editing");

    client.close();
    await daemon.stop();
  }, 20_000);
  it("binds a native-picked folder through daemon IPC and keeps host paths outside the renderer RPC surface", async () => {
    const aveHome = await mkdtemp(path.join(os.tmpdir(), "ave-workspace-home-"));
    const directory = await mkdtemp(path.join(os.tmpdir(), "ave-user-directory-"));
    tempDirs.push(aveHome, directory);
    const daemon = await launchDesktopDaemon({ aveHome });
    daemons.push(daemon);
    const project = await daemon.createWorkspaceProject({ requestId: "desktop-workspace", title: "本地工作文件夹", directory });
    expect(project.workspace).toEqual({ directory: await realpath(directory), automaticExecution: true });
    expect(await daemon.workspaceDirectory(project.projectId)).toBe(await realpath(directory));
    expect(project.conversations).toHaveLength(1);
    const client = new AveClient({ url: daemon.wsUrl, auth: { kind: "localOwner", token: daemon.ownerToken }, WebSocketImpl: WebSocket as never, reconnect: false });
    await client.connect();
    await expect(client.call("video.v1.create_project", { requestId: "bad-path", title: "不可选择宿主路径", directory })).rejects.toThrow();
    expect((await client.getProject(project.projectId)).workspace).toEqual(project.workspace);
    client.close();
  }, 20000);

});
