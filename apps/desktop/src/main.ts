import path from "node:path";
import {
  CreateProjectInputSchema,
  ProjectRequestSchema,
  StartPlanningRunInputSchema,
} from "@ave/contracts";
import { ChatGptAccount, type SecretStorage } from "./chatgpt-account.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchDesktopDaemon } from "./daemon-launcher.js";
import { manualEditorScheme, registerManualEditor } from "./manual-editor.js";
import { buildDesktopWindowOptions, isAllowedIpcChannel } from "./security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function startElectronDesktopApp(): Promise<void> {
  const electronModuleName = "electron";
  const electron = (await import(electronModuleName)) as {
    app: {
      requestSingleInstanceLock(): boolean;
      whenReady(): Promise<void>;
      on(event: string, listener: () => void): void;
      quit(): void;
      getPath(name: string): string;
    };
    net: { fetch(url: string): Promise<Response> };
    protocol: Parameters<typeof registerManualEditor>[0] & {
      registerSchemesAsPrivileged(schemes: (typeof manualEditorScheme)[]): void;
    };
    safeStorage: SecretStorage;
    shell: {
      openExternal(url: string): Promise<void>;
      openPath(path: string): Promise<string>;
    };
    BrowserWindow: new (
      options: ReturnType<typeof buildDesktopWindowOptions>,
    ) => {
      webContents: {
        mainFrame: unknown;
        setWindowOpenHandler(handler: () => { action: "deny" }): void;
      };
      loadFile(filePath: string): Promise<void>;
    };
    ipcMain: {
      handle(
        channel: string,
        listener: (
          event: { sender: unknown; senderFrame?: { url: string } },
          input?: unknown,
        ) => Promise<unknown>,
      ): void;
    };
    dialog: {
      showOpenDialog(
        options: Record<string, unknown>,
      ): Promise<{ canceled: boolean; filePaths: string[] }>;
    };
  };

  if (!electron.app.requestSingleInstanceLock()) {
    electron.app.quit();
    return;
  }
  electron.protocol.registerSchemesAsPrivileged([manualEditorScheme]);
  await electron.app.whenReady();
  const manualEditorUrl = registerManualEditor(
    electron.protocol,
    (url) => electron.net.fetch(url),
    path.join(__dirname, "manual-editor"),
  );
  const aveHome = path.join(electron.app.getPath("userData"), "ave-home");
  const daemon = await launchDesktopDaemon({ aveHome });

  const preloadPath = path.join(__dirname, "preload.cjs");
  const win = new electron.BrowserWindow(
    buildDesktopWindowOptions(preloadPath),
  );
  const webHtml = path.resolve(__dirname, "../../web/dist/browser/index.html");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const account = new ChatGptAccount(
    path.join(electron.app.getPath("userData"), "chatgpt"),
    electron.safeStorage,
    (url) => electron.shell.openExternal(url),
  );
  const registerSafe = (
    channel: string,
    handler: (input?: unknown) => Promise<unknown>,
  ) => {
    if (!isAllowedIpcChannel(channel)) {
      throw new Error(`Disallowed IPC channel: ${channel}`);
    }
    electron.ipcMain.handle(channel, async (event, input) => {
      if (
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame?.url !== pathToFileURL(webHtml).href
      )
        throw new Error("无效的桌面请求来源");
      return handler(input);
    });
  };

  registerSafe("ave:get-daemon-config", async () => ({
    wsUrl: daemon.wsUrl,
    ownerToken: daemon.ownerToken,
    aveHome: daemon.aveHome,
    manualEditorUrl,
  }));

  registerSafe("ave:pick-source-file", async () => {
    const res = await electron.dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "视频和图片", extensions: ["mp4", "mov", "mkv", "webm", "png", "jpg", "jpeg"] }],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  registerSafe("ave:create-workspace-project", async (raw) => {
    const input = CreateProjectInputSchema.parse(raw);
    const selection = await electron.dialog.showOpenDialog({
      title: "选择项目工作文件夹",
      buttonLabel: "使用此文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (selection.canceled || !selection.filePaths[0]) return null;
    return daemon.createWorkspaceProject({
      requestId: input.requestId,
      title: input.title,
      directory: selection.filePaths[0],
    });
  });
  registerSafe("ave:open-workspace", async (raw) => {
    const { projectId } = ProjectRequestSchema.parse(raw);
    const directory = await daemon.workspaceDirectory(projectId);
    if (!directory) throw new Error("项目尚未绑定工作文件夹");
    const error = await electron.shell.openPath(directory);
    if (error) throw new Error(error);
  });

  registerSafe("ave:open-external", async (raw) => {
    if (typeof raw !== "string") throw new Error("链接无效");
    const url = new URL(raw);
    if (!["https:", "http:", "mailto:"].includes(url.protocol))
      throw new Error("不支持的链接类型");
    await electron.shell.openExternal(url.href);
  });

  registerSafe("ave:account-status", async () => account.status());
  registerSafe("ave:account-login", async () => account.login());
  registerSafe("ave:account-cancel", async () => account.cancel());
  registerSafe("ave:account-logout", async () => {
    daemon.cancelChatGpt();
    await account.logout();
  });
  registerSafe("ave:account-models", async () => account.models());
  registerSafe("ave:account-usage", async () =>
    electron.shell.openExternal("https://chatgpt.com/settings/usage"),
  );
  registerSafe("ave:account-plan", async (raw) => {
    const input = StartPlanningRunInputSchema.parse(raw);
    if (input.model?.provider !== "chatgpt")
      throw new Error("请选择 ChatGPT 模型");
    const version = account.sessionVersion;
    return daemon.startChatGpt(input, async () => {
      if (version !== account.sessionVersion) throw new Error("账号已变更");
      const token = await account.access();
      if (version !== account.sessionVersion) throw new Error("账号已变更");
      return token;
    });
  });
  await win.loadFile(webHtml);

  electron.app.on("window-all-closed", () => {
    void daemon.stop().finally(() => electron.app.quit());
  });
}

if (process.versions?.electron) {
  void startElectronDesktopApp();
}
