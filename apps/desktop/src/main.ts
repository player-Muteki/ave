import { app, BrowserWindow, Menu, Notification, dialog, ipcMain, protocol, session, shell } from "electron";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  EditorError, IdSchema, VersionRefSchema, describeEditorError, editorFailure, isMethod, operations, type StudioEvent,
} from "@ave/contracts";
import { Host } from "./host.js";
import { entry, handle, loginDestination } from "./protocol.js";
import { Files, filmExtension, saveCut } from "./files.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const home = resolve(process.env.AVE_HOME ?? join(homedir(), ".ave"));
const profile = join(home, "desktop");
mkdirSync(profile, { recursive: true, mode: 0o700 });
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
  event: event => { send("event", event); void notify(event).catch(() => {}); },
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

async function notify(event: StudioEvent) {
  if (!event.notify || !event.summary || main.isFocused() || !Notification.isSupported() ||
      process.env.AVE_SILENT === "1" || Date.now() - event.at > 120_000) return;
  const project = await host.connection().call("project.get", { project: event.project });
  if (!project.notify) return;
  const notification = new Notification({ title: project.name, body: event.summary, silent: true });
  notification.once("click", () => { foreground(); send("select", event.project); });
  notification.show();
}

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
  bind("status", () => host.status);
  bind("lan", enabled => host.setLan(enabled));
  bind("call", (method: string, params: unknown) => {
    if (!isMethod(method) || /^(upload\.|download\.|voice\.|notification\.|cut\.save$|project\.run$)/.test(method))
      editorFailure("PERMISSION_DENIED", "请使用桌面专用的素材或工程操作");
    if (method === "model.login") return host.login(operations[method].input.parse(params));
    const data = operations[method].input.parse(params);
    return host.connection().call(method, data);
  });
  bind("import", async (ref, dropped?: string[]) => {
    const project = VersionRefSchema.parse(ref);
    const paths = dropped ?? (await dialog.showOpenDialog(main, {
      title: "导入原始素材", properties: ["openFile", "multiSelections"],
    })).filePaths;
    return files.import(host.connection(), project, paths);
  });
  bind("save-film", async (id, part?: "captions") => {
    if (part !== undefined && part !== "captions") editorFailure("INVALID_ARGUMENT", "未知的导出文件类型");
    const client = host.connection();
    const job = await client.call("job.get", { job: IdSchema.parse(id) });
    const ext = filmExtension(job, part);
    const { canceled, filePath } = await dialog.showSaveDialog(main, {
      title: job.result?.document ? "保存 " + job.result.document.format.toUpperCase() + " 文件"
        : part ? "保存已复查的字幕" : job.result?.qa?.still ? "保存已复查的单帧" : "保存已复查的成片",
      defaultPath: "AVE-v" + job.version + (job.result?.qa?.still ? "-f" + job.result.qa.still.frame : "") + ext,
      filters: [{ name: ext.slice(1).toUpperCase(), extensions: [ext.slice(1)] }],
    });
    return !canceled && !!filePath && files.save(client, job, filePath, part);
  });
  bind("save-cut", (params, bytes) => saveCut(host.connection(), params, bytes));
  bind("cancel", () => files.cancel());
  bind("minimize", () => main.minimize());
  bind("close", () => { void finish(); });
}

async function run() {
  const web = join(root, "apps/web/dist");
  const engine = join(process.env.AVE_ENGINE_DIR ?? join(root, ".tools"), "filmcraft-web-0.21.1");
  protocol.handle("ave", request => handle(request, web, engine, () => host.connection()));
  session.defaultSession.setPermissionRequestHandler((_web, _permission, decide) => decide(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on("will-download", event => event.preventDefault());
  installActions();
  Menu.setApplicationMenu(process.platform === "darwin" ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }]) : null);
  main = new BrowserWindow({
    width: 1440, height: 900, minWidth: 370, minHeight: 560, title: "AVE", show: false, backgroundColor: "#191d24",
    webPreferences: {
      preload: join(here, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false, navigateOnDragDrop: false,
    },
  });
  main.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  main.webContents.on("will-navigate", event => event.preventDefault());
  main.webContents.on("will-frame-navigate", event => {
    if (event.isMainFrame || !/^ave:\/\/cut\/cut\.html(?:\?.*)?$/.test(event.url)) event.preventDefault();
  });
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
