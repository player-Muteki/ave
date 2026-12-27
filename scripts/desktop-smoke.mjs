import { _electron as electron } from "playwright-core";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { binaries } from "../services/daemon/dist/runtime.js";

const home = await mkdtemp(join(tmpdir(), "ave-native-desktop-smoke-"));
const source = join(home, "原生烟测.mp4");
const snapshot = join(home, "approved.png");
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const deadline = { timeout: 30_000 };
const errors = [];
let app;
let page;

async function launch() {
  const env = {
    ...process.env, AVE_HOME: home, AVE_SHOW_INACTIVE: "1", AVE_SILENT: "1", AVE_LAN: "0",
    AVE_PORT: "0", AVE_RELAY: "", AVE_HOST_NAME: "原生烟测工作站",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.AVE_LOCAL_MODEL;
  delete env.AVE_LOCAL_URL;
  const executablePath = process.env.AVE_SMOKE_EXECUTABLE;
  const args = ["--lang=zh-CN", "--disable-background-networking"];
  if (process.env.AVE_SMOKE_NET_LOG) args.push(`--log-net-log=${resolve(process.env.AVE_SMOKE_NET_LOG)}`);
  if (executablePath) {
    delete env.AVE_ENGINE_DIR;
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
  } else {
    args.push(resolve("apps/desktop"));
  }
  if (process.platform === "linux" && !process.env.AVE_SMOKE_DISPLAY) {
    args.unshift("--ozone-platform=x11", "--enable-unsafe-swiftshader");
  }
  app = await electron.launch({ executablePath, args, env, cwd: executablePath ? home : process.cwd(), timeout: 30_000 });
  if (executablePath) {
    assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
    assert.equal(await app.evaluate(({ app }) => app.getAppPath()),
      await app.evaluate(() => process.resourcesPath + "/app").then(path => resolve(path)));
  }
  app.context().on("page", p => p.on("pageerror", error => errors.push(error.message.slice(0, 240))));
  page = await app.firstWindow(deadline);
  page.setDefaultTimeout(15_000);
  await app.evaluate(({ dialog }, { source, snapshot }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: snapshot });
  }, { source, snapshot });
  await page.waitForFunction(() => !!window.ave);
  const connectedDeadline = Date.now() + deadline.timeout;
  for (;;) {
    const status = await page.evaluate(() => window.ave.status());
    if (status.connected) break;
    if (Date.now() >= connectedDeadline) {
      throw new Error(`workstation did not connect: ${JSON.stringify(status)}`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function projectNamed(name) {
  return page.evaluate(async name => {
    const rows = await window.ave.call("native.project.list", {});
    return rows.find(row => row.name === name);
  }, name);
}

try {
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror",
    "-f", "lavfi", "-i", "testsrc2=s=32x18:r=25:d=2",
    "-f", "lavfi", "-i", "sine=frequency=432:sample_rate=48000:duration=2",
    "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le",
    "-video_track_timescale", "25", "-shortest", "-y", source,
  ], { timeout: 60_000 });
  const original = await hash(source);
  const legacyBytes = Buffer.from(JSON.stringify({
    format: "filmcraft.project", schema_version: 19, project: { name: "原样保留" },
  }));
  const legacyFiles = [];
  for (const name of ["原样保留.fcproj", "disguised.wav"]) {
    const path = join(home, name);
    await writeFile(path, legacyBytes, { mode: 0o444 });
    legacyFiles.push({ path, before: await hash(path) });
  }
  await launch();
  console.log("smoke: application launched", await page.evaluate(() => window.ave.status()));
  const initialRows = await page.evaluate(() => window.ave.call("native.project.list", {}));
  console.log(`smoke: initial native list returned ${initialRows.length} projects`);

  const security = await page.evaluate(() => ({
    node: typeof window.require !== "undefined" || typeof window.process !== "undefined",
    secrets: Object.keys(window.ave).some(key => /token|credential|access|password/i.test(key)),
  }));
  assert.deepEqual(security, { node: false, secrets: false });
  if (process.platform === "linux") {
    const pid = await (await app.browserWindow(page)).evaluate(w => w.webContents.getOSProcessId());
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    assert.match(status, /^NoNewPrivs:\s+1$/m);
    assert.match(status, /^Seccomp:\s+2$/m);
  }
  await assert.rejects(page.evaluate(() => window.ave.call("project.list", {})), /原生方法|旧方法|不提供/);
  console.log("smoke: legacy RPC refused", await page.evaluate(() => window.ave.status()));

  // The real main-process picker and chunked SDK must refuse both the old name
  // and a renamed file with the old content marker, without touching the source.
  for (const legacy of legacyFiles) {
    console.log(`smoke: stubbing legacy picker ${legacy.path}`);
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, legacy.path);
    console.log(`smoke: requesting legacy refusal ${legacy.path}`);
    const message = await page.evaluate(async () => {
      try {
        await window.ave.createNativeProject({ name: "旧工程拒绝", size: [32, 18], fps: [25, 1], audioRate: 48000 });
        return "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    console.log(`smoke: legacy refusal returned ${message}`);
    assert.match(message, /旧版工程文件不受支持/);
    assert.equal(await hash(legacy.path), legacy.before, "legacy input changed during refusal");
    assert.deepEqual(await readFile(legacy.path), legacyBytes, "legacy input bytes changed during refusal");
  }
  assert.equal(await page.evaluate(async () => (await window.ave.call("native.project.list", {})).length), 0);
  console.log("smoke: legacy inputs refused with unchanged bytes and hashes");
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, source);
  console.log("smoke: starting native picker");

  // Real picker -> read-only chunk upload -> native create -> independent preview.
  await page.keyboard.press("ControlOrMeta+Shift+n");
  await page.locator('dialog input[name="name"]').fill("原生烟测");
  await page.locator('dialog input[name="width"]').fill("32");
  await page.locator('dialog input[name="height"]').fill("18");
  await page.locator('dialog input[name="fps"]').fill("25");
  await page.getByRole("button", { name: "选择媒体并创建", exact: true }).click();
  await page.getByRole("button", { name: "监看", exact: true }).click();
  await page.locator(".rv-project", { hasText: "原生烟测" }).waitFor(deadline);
  await page.locator(".rv-project", { hasText: "原生烟测" }).click();
  const created = await projectNamed("原生烟测");
  assert.ok(created?.id);
  assert.equal(await hash(source), original, "original media changed during import");
  console.log("smoke: native project created from the real picker");
  await page.getByRole("button", { name: "时间线", exact: true }).click();
  await page.getByLabel("审片监看",{exact:true}).waitFor();
  await page.keyboard.press("Control+Shift+1");
  await page.getByRole("button", { name: "渲染单帧", exact: true }).click();
  await page.locator(".native-preview img").waitFor({ timeout: 120_000 });
  await page.waitForFunction(() => {
    const image = document.querySelector(".native-preview img");
    return image && image.complete && image.naturalWidth > 0;
  });
  console.log("smoke: preview image decoded and visible");

  // Request, approval and save are separate actions; only approved bytes save.
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await page.locator('section[aria-label="原生导出"] select').selectOption("png");
  await page.getByRole("button", { name: "登记导出请求", exact: true }).click();
  await page.getByRole("button", { name: "批准", exact: true }).waitFor(deadline);
  await page.getByRole("button", { name: "批准", exact: true }).click();
  const save = page.getByRole("button", { name: "保存到本机", exact: true });
  await save.waitFor({ timeout: 120_000 });
  await save.click();
  await page.getByText("已保存并逐包校验，未覆盖同名文件。", { exact: true }).waitFor(deadline);
  assert.match(await hash(snapshot), /^[a-f0-9]{64}$/);
  console.log("smoke: approved export saved and verified");

  // A caption-only project exercises the same version semantics without media.
  const caption = await page.evaluate(async () => {
    const value = {
      format: "ave", schemaVersion: 1, assets: [], fonts: [{ id: "font", sha256: "b".repeat(64) }],
      sequence: {
        id: "seq", size: [32, 18], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "captions", kind: "caption", cues: [
          { id: "cue-a", frames: [0, 25], text: "第一行字幕", fontId: "font" },
          { id: "cue-b", frames: [60, 85], text: "第二行字幕", fontId: "font" },
        ] }],
      }, constraints: [], annotations: [], markers: [],
    };
    return window.ave.call("native.project.create", { name: "字幕烟测", snapshot: JSON.stringify(value) });
  });
  await page.getByRole("button", { name: "监看", exact: true }).click();
  await page.locator(".rv-project", { hasText: "字幕烟测" }).click();
  await page.getByRole("button", { name: "时间线", exact: true }).click();
  await page.getByLabel("审片监看",{exact:true}).waitFor();
  await page.keyboard.press("Control+Shift+1");
  const cue = page.locator('[data-cue-id="cue-a"]');
  await cue.waitFor(deadline);
  await cue.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(async id => {
    const view = await window.ave.call("native.project.get", { project: id });
    if (view.version !== 2) return false;
    const value = JSON.parse(await window.ave.call("native.project.snapshot", { project: id }));
    const track = value.sequence.tracks.find(track => track.kind === "caption");
    return JSON.stringify(track.cues.find(cue => cue.id === "cue-a").frames) === "[1,26]";
  }, caption.id);
  await page.getByRole("button", { name: "撤销剪辑", exact: true }).click();
  await page.waitForFunction(async id => {
    const view = await window.ave.call("native.project.get", { project: id });
    if (view.version !== 3) return false;
    const value = JSON.parse(await window.ave.call("native.project.snapshot", { project: id }));
    const track = value.sequence.tracks.find(track => track.kind === "caption");
    return JSON.stringify(track.cues.find(cue => cue.id === "cue-a").frames) === "[0,25]";
  }, caption.id);
  console.log("smoke: caption edit and undo verified");

  // Restart the real application and read both native projects back.
  await app.close();
  app = undefined;
  await launch();
  assert.ok(await projectNamed("原生烟测"));
  const restored = await projectNamed("字幕烟测");
  assert.equal(restored.version, 3);
  console.log("smoke: restart restored both native projects");
  assert.deepEqual(errors, []);
  console.log("Native desktop smoke passed: legacy name/content refusal with unchanged hashes, picker/upload/create, preview, approval/save, caption edit/undo and restart; no legacy RPC fallback");
} finally {
  if (app) await app.close().catch(() => {});
  await rm(home, { recursive: true, force: true });
}
