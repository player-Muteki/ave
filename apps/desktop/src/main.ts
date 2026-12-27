import { app, BrowserWindow, Menu, dialog, ipcMain, protocol, session, shell } from "electron";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import {
  EditorError, describeEditorError, editorFailure,
  NativeCreateFromMediaSchema, NativeExportDownloadSchema,
} from "@ave/contracts/native";
import { Host } from "./host.js";
import { entry, handle, loginDestination } from "./protocol.js";
import { Files, nativeExportExtension } from "./files.js";
import { routeCall } from "./bridge.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const home = resolve(process.env.AVE_HOME ?? join(homedir(), ".ave"));
const profile = join(home, "desktop");
mkdirSync(profile, { recursive: true, mode: 0o700 });
// The renderer only uses the local ave:// scheme. Do not let Chromium read the
// workstation's system proxy or upgrade loopback work to public DoH providers;
// daemon/Pi network configuration is independent of these Chromium switches.
// Chromium's failure sentinel is ^NOTFOUND; ~NOTFOUND is a real hostname and
// would make the resolver perform its external IPv6 reachability probe.
app.commandLine.appendSwitch("no-proxy-server");
app.commandLine.appendSwitch("disable-features", "DnsOverHttpsUpgrade,DohFallbackAllowedWithLocalNameservers");
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ^NOTFOUND, EXCLUDE localhost");
// Disable dictionary downloads as each session is created, before the default
// session can initialize its spellchecker at app ready. Even if Chromium starts
// its downloader anyway, the loopback URL cannot send a request off this host.
app.on("session-created", session => {
  session.setSpellCheckerEnabled(false);
  session.setSpellCheckerDictionaryDownloadURL("https://127.0.0.1:9/");
});
app.setName("AVE");
app.setPath("userData", profile);
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{
  scheme: "ave",
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
}]);

let main: BrowserWindow;
let quitting = false;
let closing = false;
let loaded = false;
function send(name: string, value?: unknown) {
  if (main && !main.isDestroyed() && !main.webContents.isDestroyed())
    main.webContents.send("ave:" + name, value);
}
function foreground() {
  if (!main || main.isDestroyed()) return;
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
}

const host = new Host({
  root: home, daemon: join(root, "services/daemon/dist/cli.js"),
  status: value => send("status", value),
  event: event => send("event", event),
  login(notice) {
    const url = loginDestination(notice.type === "auth_url" ? notice.url : notice.verificationUri);
    if (!url) return;
    void shell.openExternal(url).catch(() => {});
    if (notice.type === "device_code") void dialog.showMessageBox(main, {
      type: "info", title: "登录 ChatGPT", message: "请在系统浏览器中输入设备码",
      detail: notice.userCode, buttons: ["知道了"],
    });
  },
});

const files = new Files(progress => send("transfer", progress));
async function finish() {
  if (quitting) return;
  quitting = true;
  files.cancel();
  main?.hide();
  await host.stop();
  app.quit();
}

function bind(channel: string, action: (...args: any[]) => unknown) {
  ipcMain.handle("ave:" + channel, async (event, ...args) => {
    if (event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame || event.senderFrame.url !== entry)
      return { error: "无权访问工作站" };
    try { return { value: await action(...args) }; }
    catch (error) {
      const message = error instanceof EditorError ? describeEditorError(error).sanitizedDetail : "操作未完成，请检查参数和工作站状态";
      return { error: message };
    }
  });
}
function installActions() {
  bind("open-web", async (href: unknown) => {
    if (typeof href !== "string" || href.length > 4096) throw new Error("链接无效");
    const url = new URL(href);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("链接无效");
    await shell.openExternal(url.href);
  });
  bind("status", () => host.status);
  bind("lan", enabled => host.setLan(enabled));
  bind("call", (method: string, params: unknown) =>
    routeCall(method, params, {
      call: (m, p) => host.connection().call(m as never, p as never),
      login: p => host.login(p),
    }));
  bind("profile-name", () => userInfo().username);
  const chosen = new Map<string,string>();
  main.webContents.on("did-start-navigation", (_event,_url,inPlace,isMain) => {
    if (isMain && !inPlace) chosen.clear();
  });
  bind("choose-attachments", async (dropped?: string[]) => {
    const paths = dropped ?? (await dialog.showOpenDialog(main, {
      title: "上传文件", properties: ["openFile", "multiSelections"],
    })).filePaths;
    return paths.map(path => {
      const token = randomUUID();
      chosen.set(token,path);
      return { token, name: basename(path) };
    });
  });
  bind("release-attachments", (tokens: string[]) => {
    for (const token of tokens) chosen.delete(token);
  });
  bind("chat-media", async (settings, tokens: string[]) => {
    const paths = tokens.map(token => {
      const path = chosen.get(token);
      if (!path) throw new Error("附件已过期，请重新选择文件");
      return path;
    });
    const names = paths.map(path => basename(path));
    if (!settings) return { names, assets: await files.uploadAssets(host.connection(), paths) };
    const input = NativeCreateFromMediaSchema.omit({ assets: true, requestId: true }).parse(settings);
    return { names, project: await files.createNative(host.connection(), { ...input, requestId: randomUUID() }, paths) };
  });
  bind("create-native", async (settings, dropped?: string[]) => {
    const input = NativeCreateFromMediaSchema.omit({ assets: true, requestId: true }).parse(settings);
    const paths = dropped ?? (await dialog.showOpenDialog(main, {
      title: "创建原生 .ave 工程", properties: ["openFile", "multiSelections"],
    })).filePaths;
    if (!paths.length) return null;
    return files.createNative(host.connection(), { ...input, requestId: randomUUID() }, paths);
  });
  bind("save-native-export", async target => {
    const { project, digest } = NativeExportDownloadSchema.omit({ offset: true, length: true }).parse(target);
    const client = host.connection();
    // The renderer names only the approval. Metadata and bytes are re-read from
    // the daemon so a forged blob or revision cannot choose the saved content.
    const rows = await client.call("native.export.list", { project });
    const approved = rows.find(row => row.digest === digest && row.state === "approved");
    const result = approved?.result;
    if (!approved || !result) editorFailure("WORKFLOW_STATE", "此导出尚未获批或复查结果已失效");
    const extension = nativeExportExtension(result.blob.mediaType);
    const { canceled, filePath } = await dialog.showSaveDialog(main, {
      title: "保存已获批并独立复查的原生导出",
      defaultPath: "AVE-" + digest.slice(0, 12) + extension,
      filters: [{ name: extension.slice(1).toUpperCase(), extensions: [extension.slice(1)] }],
    });
    if (canceled || !filePath) return false;
    return files.saveNativeExport(client, { project, digest }, filePath, result.blob, approved.revision);
  });
  bind("cancel", () => files.cancel());
  bind("minimize", () => main.minimize());
  bind("close", () => { void finish(); });
}

async function run() {
  const web = join(root, "apps/web/dist");
  protocol.handle("ave", request => handle(request, web, () => host.connection(), home));
  session.defaultSession.setPermissionRequestHandler((_web, _permission, decide) => decide(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  Menu.setApplicationMenu(process.platform === "darwin" ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }]) : null);
  main = new BrowserWindow({
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hiddenInset" as const,
      trafficLightPosition: { x: 16, y: 13 },
    } : {}),
    width: 1440, height: 900, minWidth: 370, minHeight: 560, title: "AVE", show: false, backgroundColor: "#191d24",
    webPreferences: {
      preload: join(here, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false, navigateOnDragDrop: false,
      // Do not download Chromium's spelling dictionary in the background.
      spellcheck: false,
    },
  });
  installActions();
  main.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  main.webContents.on("will-navigate", event => event.preventDefault());
  main.webContents.on("will-frame-navigate", event => event.preventDefault());
  let lastRecovery = 0;
  main.webContents.on("render-process-gone", async (_event, { reason }) => {
    loaded = false;
    if (quitting || main.isDestroyed()) return;
    // Keep the existing Daemon and native checkout alive. Avoid an automatic
    // reload loop on memory pressure or repeated renderer faults.
    if (reason === "oom" || Date.now() - lastRecovery < 60_000) {
      const choice = await dialog.showMessageBox(main, {
        type: "warning", title: "AVE", message: reason === "oom" ? "内存不足，工作台页面已关闭" : "工作台页面意外退出",
        detail: "后台任务仍在运行。重新加载可恢复已保存的精剪版本。退出工作站将中断后台任务。",
        buttons: ["重新加载", "退出工作站"], defaultId: 0, cancelId: 0,
      });
      if (choice.response === 1) return finish();
    }
    if (quitting || main.isDestroyed()) return;
    lastRecovery = Date.now();
    closing = false;
    try { await main.loadURL(entry); loaded = true; }
    catch {
      if (!quitting) dialog.showErrorBox("AVE", "无法重新加载工作台。后台任务仍在运行，关闭窗口将退出工作站。");
    }
  });
  main.on("minimize", () => send("pause"));
  main.on("close", event => {
    if (quitting) return;
    event.preventDefault();
    if (!loaded || main.webContents.isCrashed()) void finish();
    else if (!closing) {
      closing = true;
      send("closing");
      setTimeout(() => { closing = false; }, 500);
    }
  });
  main.once("ready-to-show", () => {
    if (process.env.AVE_SHOW_INACTIVE === "1") main.showInactive();
    else main.show();
  });
  host.start();
  await main.loadURL(entry);
  loaded = true;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", foreground);
  app.on("activate", foreground);
  app.on("before-quit", event => {
    if (quitting || !main || main.isDestroyed()) return;
    event.preventDefault();
    main.close();
  });
  void app.whenReady().then(run).catch(() => {
    dialog.showErrorBox("AVE", "无法加载工作台。请检查应用和引擎安装。");
    void finish();
  });
}
