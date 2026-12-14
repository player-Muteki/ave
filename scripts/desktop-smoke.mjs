import { _electron as electron } from "playwright-core";
import { appendFile, lstat, mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { ContentAddressedStore } from "@ave/cas";
import { binaries } from "../services/daemon/dist/process.js";
import { Studio } from "../services/daemon/dist/index.js";
import { serveFixture } from "./helpers/loopback-model.mjs";

const notes = { continuity: "在切点前后检查运动色块，位置连续。", captions: "没有字幕。", light: "色条边界清晰，未新增调色。",
  rhythm: "沿测试信号每四帧放置切口，方便检查连续性。", audio: "对照 432 Hz 正弦信号检查音轨。" };
const cuts = Array.from({ length: 11 }, (_, index) => 28 + index * 4);
const evidenceFrames = [24, 25, 26, ...cuts.flatMap(frame => [frame - 1, frame]), 71];
const model = await serveFixture([
  { tool: "filmcraft_inspect", input: { kind: "state" } },
  { tool: "filmcraft_run", input: { commands: [{ id: "timeline.razor", params: { frame: 26 } }], frames: [24, 25, 26, 27] } },
  { tool: "filmcraft_inspect", input: { kind: "critique", round: 1, verdict: "refine",
    notes: { ...notes, rhythm: "第二秒首个切点之后需要增加等间距切口。" } } },
  "第 26 帧已经切开。接下来在第二、三秒增加一组等间隔切点，复查第 26 帧及新增切点两侧的画面和声音。",
  { tool: "filmcraft_run", input: { commands: cuts.map(frame =>
    ({ id: "timeline.razor", params: { frame } })), frames: evidenceFrames } },
  { tool: "filmcraft_inspect", input: { kind: "critique", round: 2, verdict: "pass", notes } },
  "第二轮回看完成。请对照右侧时间线，点击新增片段跳到切点，检查画面的连续性和声音。"
]);
const home = await mkdtemp(join(tmpdir(), "ave-desktop-smoke-"));
const screens = process.env.AVE_SMOKE_DIR;
const source = join(home, "走廊 · A 机.mp4");
const film = join(home, "approved.mp4");
const sidecar = join(home, "approved.srt");
const snapshot = join(home, "approved.png");
const timeline = join(home, "approved.fcpxml");
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const deadline = { timeout: 30_000 };
let app, page;
const errors = [];
const shot = async name => {
  if (!screens) return;
  await mkdir(screens, { recursive: true });
  await page.screenshot({ path: join(screens, name + ".png"), animations: "disabled" });
};
const button = name => page.getByRole("button", { name, exact: true });
const click = name => button(name).first().click({ timeout: 10_000 });
const select = async name => page.getByText(name, { exact: true }).first().waitFor(deadline);
const resize = async (width, height) => {
  const window = await app.browserWindow(page);
  await window.evaluate((w, [width, height]) => w.setContentSize(width, height), [width, height]);
  await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height]);
};

try {
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24",
    "-f", "lavfi", "-i", "sine=f=432:r=48000", "-t", "3", "-c:v", "libx264", "-threads", "2", "-c:a", "aac",
    "-movflags", "+faststart", source,
  ], { timeout: 60_000 });
  // A seekable MP4 can be opened without ever copying a trailing free box.
  const padding = Buffer.alloc(5 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4);
  await appendFile(source, padding);
  const original = await hash(source);
  const env = { ...process.env, AVE_HOME: home, AVE_SHOW_INACTIVE: "1", AVE_SILENT: "1", AVE_LAN: "0",
    AVE_PORT: "0", AVE_RELAY: "", AVE_LOCAL_MODEL: "fixture", AVE_LOCAL_URL: model.url, AVE_LOCAL_VISION: "1", AVE_HOST_NAME: "测试工作站" };
  delete env.ELECTRON_RUN_AS_NODE;
  const executablePath = process.env.AVE_SMOKE_EXECUTABLE;
  const args = ["--lang=zh-CN", "--disable-background-networking"];
  if (executablePath) {
    delete env.AVE_ENGINE_DIR;
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
  } else args.push(resolve("apps/desktop"));
  if (process.platform === "linux" && !process.env.AVE_SMOKE_DISPLAY) args.unshift("--ozone-platform=x11", "--enable-unsafe-swiftshader");
  app = await electron.launch({ executablePath, args, env, cwd: executablePath ? home : process.cwd(), timeout: 30_000 });
  if (executablePath) {
    assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
    assert.equal(await app.evaluate(({ app }) => app.getAppPath()), await app.evaluate(() => process.resourcesPath + "/app")
      .then(path => resolve(path)));
  }
  app.context().on("page", p => p.on("pageerror", e => errors.push(e.message.slice(0, 240))));
  page = await app.firstWindow(deadline);
  page.on("console", msg => {
    if (msg.type() === "error") console.log("Renderer", msg.text().slice(0, 240));
  });
  await app.evaluate(({ dialog }, { source, film, sidecar, snapshot, timeline }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
    const picker = new Promise(resolve => { globalThis.aveReleasePicker = resolve; });
    dialog.showSaveDialog = async (_, { defaultPath }) => {
      await picker;
      return {
        canceled: false, filePath: defaultPath.endsWith(".fcpxml") ? timeline
          : defaultPath.endsWith(".srt") ? sidecar : defaultPath.endsWith(".png") ? snapshot : film,
      };
    };
  }, { source, film, sidecar, snapshot, timeline });
  page.setDefaultTimeout(15_000);
  await page.waitForFunction(() => !!window.ave);
  await page.waitForFunction(async () => (await window.ave.status()).connected);
  const security = await page.evaluate(() => ({
    node: typeof window.require !== "undefined" || typeof window.process !== "undefined",
    secrets: Object.keys(window.ave).some(k => /token|credential|access|password/i.test(k)),
  }));
  assert.deepEqual(security, { node: false, secrets: false });
  if (process.platform === "linux") {
    const pid = await (await app.browserWindow(page)).evaluate(w => w.webContents.getOSProcessId());
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    assert.match(status, /^NoNewPrivs:\s+1$/m, "Renderer can acquire new privileges");
    assert.match(status, /^Seccomp:\s+2$/m, "Renderer has no seccomp filter");
    console.log("Renderer privilege and seccomp restrictions verified");
  }
  await resize(1440, 900);
  await select("从一条时间线开始");
  await shot("00-start");
  await click("新建项目");
  await page.locator('dialog input[name="name"]').fill("海风 · 第一版");
  await shot("01-project");
  await click("创建项目");
  await select("这条时间线还没有改动。");
  await click("导入");
  await page.waitForFunction(() => document.querySelector(".monitor video")?.readyState >= 2);
  console.log("Project created from trusted chooser, source decoded");
  await click("成片");
  await click("渲染预览");
  await page.waitForFunction(() => document.querySelector('video[aria-label="成片预览"]')?.readyState >= 2, null, deadline);
  const injectFailure = process.env.AVE_SMOKE_CRASH === "1" && process.platform === "linux";
  if (injectFailure) {
    const preview = await page.evaluate(async () => {
      const [row] = await window.ave.call("project.list", {});
      return (await window.ave.call("job.list", { project: row.id })).find(job => job.input.kind === "preview");
    });
    const file = new ContentAddressedStore(join(home, "cas")).pathFor(preview.result.blob);
    const info = await lstat(file);
    assert.ok(info.isFile() && info.nlink === 1 && preview.result.blob.sha256 !== original);
    await rm(file);
    console.log("Testing a missing disposable preview, expecting one failed media request");
    await page.evaluate(() => {
      // Chromium may keep the whole three-second clip in a media buffer.
      const movie = document.querySelector('video[aria-label="成片预览"]');
      const url = new URL(movie.src);
      url.searchParams.set("reload", "1");
      movie.src = url.href;
    });
    await click("重试预览");
    await page.waitForFunction(old => {
      const movie = document.querySelector('video[aria-label="成片预览"]');
      return movie?.readyState >= 2 && !movie.src.includes(old);
    }, preview.id, deadline);
    assert.equal((await page.evaluate(job => window.ave.call("job.get", { job }), preview.id)).status, "failed");
    console.log("Rebuilt and decoded a missing preview from the retry button");
  }
  await click("对比");
  await page.locator('[aria-label="原片与成片分界"]').focus();
  await page.keyboard.press("ArrowLeft");
  await click("下一帧");
  await click("播放");
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="播放头"]')?.value) > 7);
  if (process.env.AVE_SMOKE_REQUIRE_WM) {
    const monitor = await app.browserWindow(page);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll("video")].some(v => !v.paused)));
    await monitor.evaluate(w => w.minimize());
    await page.waitForFunction(() => [...document.querySelectorAll("video")].every(v => v.paused),
      null, { polling: 100, timeout: 1500 });
    assert.equal(await monitor.evaluate(w => w.isMinimized()), true);
    await app.evaluate(({ app }) => { app.emit("activate"); });
    await button("播放").waitFor(deadline);
  } else await click("暂停");
  const cursor = Number(await page.locator('[aria-label="播放头"]').inputValue());
  await shot("02-review");
  await click("切换浅色");
  await shot("03-light");
  await click("切换深色");
  console.log("Both players ready, playhead advanced", cursor);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.checkoutReads = [];
    window.fetch = (...args) => {
      const req = new Request(...args);
      if (req.url.startsWith("ave://studio/media/") && decodeURIComponent(req.url).includes('"kind":"source"'))
        window.checkoutReads.push(req.headers.get("range"));
      return fetch(...args);
    };
  });
  await click("进精剪");
  await page.locator('iframe[title="FilmCraft"]').waitFor(deadline);
  const editor = await page.waitForEvent("framenavigated", {
    predicate: f => f.url().startsWith("ave://cut/"), timeout: 3000,
  }).catch(() => page.frames().find(f => f.url().startsWith("ave://cut/")));
  assert.ok(editor);
  await page.waitForFunction(() => !document.querySelector(".editor-cover") || !document.querySelector(".editor-cover .spin"), null, { timeout: 70_000 });
  const issue = await page.locator(".editor-cover").textContent({ timeout: 350 }).catch(() => null);
  assert.equal(issue, null);
  assert.equal(await editor.evaluate(() => typeof window.ave), "undefined");
  const reads = await page.evaluate(() => window.checkoutReads);
  assert.ok(reads.length, "FilmCraft must read the source through the workstation");
  assert.ok(reads.every(span => /^bytes=\d+-\d+$/.test(span)), "Whole media reads are not allowed on checkout");
  assert.ok(reads.every(span => {
    const [, a, b] = span.match(/(\d+)-(\d+)/);
    return Number(b) - Number(a) < 1024 * 1024;
  }), "No editor request should exceed a FilmCraft cache page");
  // Inspect the backing store even if the AVE bridge hid OPFS from the editor.
  const browserCopies = () => editor.evaluate(async () => {
    const storage = Reflect.get(Navigator.prototype, "storage", navigator);
    return Array.fromAsync((await storage.getDirectory()).keys());
  });
  assert.deepEqual(await browserCopies(), [], "The editor must not persist media in OPFS");
  const inspected = await editor.evaluate(async () => {
    const meta = await window.filmcraft.execute("sequence.inspect", {});
    const [first] = meta.video[0].items;
    return { frame: Math.round(meta.playhead * 24 / 254016000000), first: first.clip, frames: meta.durationFrames };
  });
  assert.equal(inspected.frame, cursor);
  assert.equal(inspected.frames, 72);
  await editor.evaluate(async () => {
    await window.filmcraft.execute("timeline.razor", { frame: 24 });
    await window.filmcraft.execute("captions.newTrack", {});
    await window.filmcraft.execute("captions.add", { text: "海风 · AVE", seconds: 0, durationSeconds: 0.5 });
    await window.filmcraft.execute("playhead.set", { frame: 24 });
    const seq = await window.filmcraft.execute("sequence.inspect", {});
    await window.filmcraft.execute("timeline.select", { clips: [seq.video[0].items[1].clip], toggle: false, add: false, linked: false });
  });
  await click("剪辑对话");
  await shot("04-editor");
  assert.deepEqual(await browserCopies(), [], "Edited projects must not autosave to OPFS");
  await click("保存精剪");
  await select("已保存到版本 3");
  const beforeReload = await page.evaluate(() => window.ave.call("cut.current", {}));
  assert.equal(beforeReload.version, 3);
  assert.equal(beforeReload.cursor.frame, 24);
  await page.reload(deadline);
  await page.locator('iframe[title="FilmCraft"]').waitFor(deadline);
  await page.locator(".editor-cover").waitFor({ state: "hidden", timeout: 70_000 });
  const recovered = page.frames().find(f => f.url().startsWith("ave://cut/"));
  assert.ok(recovered);
  assert.deepEqual(await page.evaluate(() => window.ave.call("cut.current", {})), beforeReload);
  const restoredSequence = await recovered.evaluate(async () => {
    const seq = await window.filmcraft.execute("sequence.inspect", {});
    return [seq.video[0].items.length, Math.round(seq.playhead * 24 / 254016000000), seq.selection];
  });
  assert.deepEqual(restoredSequence, [2, 24, beforeReload.cursor.selection]);
  console.log("Reattached to the same lease, two clips and selected playhead after renderer restart");
  await click("保存并返回");
  await page.locator(".reviewing").waitFor(deadline);
  assert.equal(await page.evaluate(() => window.ave.call("cut.current", {})), null);
  await select("版本 3");
  assert.equal(await page.locator('[aria-label="播放头"]').inputValue(), "24");
  await select("选中 1 个片段");
  console.log("WASM FilmCraft entered, actual razor, selection, cursor and snapshot saved");
  await click("撤销");
  await select("版本 4");
  await click("重做");
  await select("版本 5");
  await click("导出");
  const captions = page.locator('dialog select[name="burnCaptions"]');
  assert.equal(await captions.inputValue(deadline), "yes");
  const format = page.locator('dialog select[name="format"]');
  await format.selectOption("wav");
  assert.equal(await captions.count(), 0);
  await format.selectOption("h264");
  await captions.selectOption("no");
  await captions.selectOption("yes");
  await page.locator('dialog select[name="captionSidecar"]').selectOption("srt");
  await page.locator('dialog input[name="lufs"]').fill("-16");
  await shot("05-export");
  await click("提交审批");
  await page.locator("dialog").getByRole("button", { name: "批准导出" }).waitFor(deadline);
  assert.match(await page.locator("dialog").innerText(), /-16 LUFS/);
  assert.match(await page.locator("dialog").innerText(), /嵌入字幕/);
  assert.match(await page.locator("dialog").innerText(), /另存首条字幕轨 SRT/);
  await shot("05-approve");
  const frameWindow = await app.browserWindow(page);
  await frameWindow.evaluate(w => w.close());
  await page.locator("dialog").getByText(/1 项待审批/).waitFor(deadline);
  await shot("05-background");
  const minimized = process.env.AVE_SMOKE_REQUIRE_WM && frameWindow.evaluate(w => new Promise(done => {
    const timeout = setTimeout(() => done(false), 7000);
    w.once("minimize", () => { clearTimeout(timeout); done(true); });
  }));
  await click("最小化并继续");
  await page.locator("dialog").waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(await page.evaluate(async () => (await window.ave.call("workstation.activity", {})).approvals), 1);
  if (minimized) {
    assert.equal(await minimized, true);
    assert.equal(await frameWindow.evaluate(w => w.isMinimized()), true);
    // DevTools can keep document.visibilityState at "visible". Use the WM
    // state of the actual X11 window as well as the native Electron event.
    if (process.platform === "linux") {
      const id = await frameWindow.evaluate(w => w.getNativeWindowHandle().readUInt32LE());
      const state = execFileSync("xprop", ["-id", String(id), "WM_STATE"], { timeout: 3000, encoding: "utf8" });
      assert.match(state, /Iconic/);
    }
    assert.ok(await page.evaluate(() => [...document.querySelectorAll("video")].every(v => v.paused)));
    console.log("Native minimize verified, pending approval and Daemon connection retained");
  }
  const restored = minimized && frameWindow.evaluate(w => new Promise(done => {
    const timer = setTimeout(() => done(false), 7000);
    w.once("restore", () => { clearTimeout(timer); done(true); });
  }));
  await app.evaluate(({ app }) => { app.emit("activate"); });
  if (restored) assert.equal(await restored, true);
  await page.waitForFunction(() => !document.hidden, null, deadline);
  await click("后台任务");
  await page.locator("dialog").getByRole("button", { name: "批准导出" }).click();
  await button("保存成片").waitFor(deadline);
  const report = page.locator("dialog .task").filter({ has: button("保存成片") }).locator(".quality");
  await report.locator("summary").click();
  assert.match(await report.innerText(), /H264 · 72 帧/);
  assert.match(await report.innerText(), /音频 1 · AAC · \d+ 采样/);
  const measured = /综合响度 (-?\d+\.\d) LUFS · 目标 -16\.0 LUFS · 真峰值 -?\d+\.\d dBTP/.exec(await report.innerText());
  assert.ok(measured && Math.abs(Number(measured[1]) + 16) < 1, "expected the approved normalization to be audible and measured");
  console.log("Approval and decoded program loudness verified", measured[0]);
  await shot("05-qa");
  await click("保存成片");
  // Hold the OS picker open: a missing progress element doesn't imply the
  // first transfer has finished or the second one can run.
  try {
    assert.equal(await button("保存字幕").isDisabled(), true, "must serialize saves before the initial progress event");
  } finally {
    await app.evaluate(() => { globalThis.aveReleasePicker(); delete globalThis.aveReleasePicker; });
  }
  await page.getByText("成片已保存", { exact: true }).waitFor(deadline);
  assert.ok((await lstat(film)).isFile());
  await click("保存字幕");
  await page.getByText("字幕已保存", { exact: true }).waitFor(deadline);
  assert.match(await readFile(sidecar, "utf8"), /海风/);
  console.log("Competing save controls locked until the first delivery was published");
  await page.locator("dialog").getByRole("button", { name: "关闭", exact: true }).click();
  await click("导出");
  await page.getByText("帧范围与画质", { exact: true }).click();
  const firstFrame = page.locator('dialog input[name="first"]');
  const lastFrame = page.locator('dialog input[name="last"]');
  await firstFrame.fill("20");
  await lastFrame.fill("17");
  await click("提交审批");
  await page.getByText("起始帧不能晚于结束帧", { exact: false }).waitFor();
  await firstFrame.fill("3");
  await page.locator('dialog input[name="quality"]').fill("89");
  await click("提交审批");
  const pendingRange = page.locator("dialog .approval");
  await pendingRange.waitFor();
  assert.match(await pendingRange.innerText(), /3–17 帧.*质量 89/);
  await pendingRange.getByRole("button", { name: "批准导出" }).click();
  await page.locator("dialog .quality summary").filter({ hasText: "15 帧" }).waitFor(deadline);
  await page.locator("dialog").getByRole("button", { name: "关闭", exact: true }).click();
  console.log("Validated inclusive range, approval and 15 decoded frames");
  await page.getByLabel("播放头", { exact: true }).fill("6");
  await click("导出");
  await page.locator('dialog select[name="format"]').selectOption("png");
  assert.equal(await page.locator('dialog input[name="frame"]').inputValue(), "6");
  assert.equal(await page.locator('dialog select[name="depth"]').inputValue(), "16");
  assert.equal(await page.locator('dialog input[name="lufs"], dialog select[name="captionSidecar"]').count(), 0);
  await shot("05-frame");
  await click("提交审批");
  await pendingRange.waitFor();
  assert.match(await pendingRange.innerText(), /第 6 帧.*PNG.*16 位/);
  await pendingRange.getByRole("button", { name: "批准导出" }).click();
  await button("保存单帧").waitFor(deadline);
  await click("保存单帧");
  await page.getByText("单帧已保存", { exact: true }).waitFor(deadline);
  assert.ok((await lstat(snapshot)).isFile());
  await page.locator("dialog").getByRole("button", { name: "关闭", exact: true }).click();
  await click("导出");
  await page.locator('dialog select[name="format"]').selectOption("vtt");
  assert.equal(await page.locator('dialog input[name="track"]').inputValue(), "1");
  await page.locator('dialog select[name="format"]').selectOption("fcpxml");
  assert.equal(await page.locator('dialog input[name="lufs"], dialog input[name="track"], dialog select[name="captionSidecar"]').count(), 0);
  await click("提交审批");
  await pendingRange.waitFor();
  assert.match(await pendingRange.innerText(), /FCPXML.*不含素材/);
  await pendingRange.getByRole("button", { name: "批准导出" }).click();
  await button("保存 FCPXML").waitFor(deadline);
  await click("保存 FCPXML");
  await page.getByText("FCPXML 已保存", { exact: true }).waitFor(deadline);
  const xml = await readFile(timeline, "utf8");
  assert.ok(xml.includes("<fcpxml ") && xml.includes("../media/") && !xml.includes(home));
  await shot("05-interchange");
  console.log("Approved FCPXML with relative media links and no embedded workstation paths");
  await page.locator("dialog").getByRole("button", { name: "关闭", exact: true }).click();
  await click("工作站设置");
  const preferred = page.getByLabel("工作站默认模型", { exact: true });
  assert.equal(await preferred.locator('option[value=""]').innerText(), "自动选择 · ave-local/fixture");
  await preferred.selectOption("ave-local/fixture");
  await page.waitForFunction(() => {
    const select = document.querySelector('select[aria-label="工作站默认模型"]');
    return select && !select.disabled && select.value === "ave-local/fixture";
  });
  await shot("05-model");
  await click("手机与设备");
  const lan = page.getByLabel("允许同一局域网内的设备连接");
  await lan.click();
  await page.waitForFunction(async () => (await window.ave.status()).lan);
  await page.locator("dialog input:checked:enabled").waitFor(deadline);
  assert.ok(await lan.isChecked());
  await click("生成配对码");
  await page.locator("dialog figure img").waitFor(deadline);
  await lan.click();
  await page.waitForFunction(async () => !(await window.ave.status()).lan);
  await page.locator("dialog input:not(:checked):enabled").waitFor(deadline);
  assert.equal(await lan.isChecked(), false);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "工作站设置");
  await click("新建分支");
  await page.locator('dialog input[name="name"]').fill("切口与节奏");
  await click("创建分支");
  await page.locator(".chat h2").getByText("切口与节奏", { exact: true }).or(page.locator(".chat .pane-head h2", { hasText: "切口与节奏" })).first().waitFor();
  await page.getByLabel("剪辑指令").fill("保留原片，在分支上添加一组切点，逐轮检查画面和音轨。");
  await click("发送");
  await page.getByText("第二轮回看完成。", { exact: false }).first().waitFor(deadline);
  assert.equal(model.requests.length, 7);
  assert.ok(JSON.stringify(model.requests[5]).includes("image_url"));
  const evidence = page.locator(".trace.evidence");
  assert.equal(await evidence.count(), 2);
  await evidence.last().locator("summary").click();
  await page.waitForFunction(() => document.querySelector("details.evidence[open] img")?.naturalWidth > 0);
  await evidence.last().getByRole("button", { name: "#24", exact: true }).click();
  await select("局部预览 · #12–71");
  await page.waitForFunction(() => {
    const video = document.querySelector('video[aria-label="成片预览"]');
    return video?.readyState >= 2 && Math.abs(video.currentTime - .5) < .002;
  });
  await click("对比");
  await page.waitForFunction(() => {
    const video = document.querySelector('video[aria-label="原片"]');
    return video?.readyState >= 2 && Math.abs(video.currentTime - 1) < .002;
  });
  await shot("08-local-preview");
  const { checkPresentation } = await import("./helpers/check-presentation.mjs");
  await checkPresentation(page, click);
  assert.equal(await page.locator('[aria-label="播放头"]').inputValue(), "25");
  await click("成片");
  console.log("Regional review mapped frame 24 to 0.5s in the preview and 1s in the original");
  await page.locator(".chat-feed").evaluate(node => { node.scrollTop = 0; });
  await shot("08-chat-top");
  const scroll = (selector, t) => page.locator(selector).evaluate((node, t) => {
    node.scrollTop = (node.scrollHeight - node.clientHeight) * t;
    return node.scrollTop;
  }, t);
  assert.ok(await scroll(".diff-list", .5) > 0);
  assert.ok(await scroll(".chat-feed", .5) > 0);
  await shot("09-chat-middle");
  await scroll(".diff-list", 1);
  await scroll(".chat-feed", 1);
  await shot("10-chat-end");
  await resize(390, 844);
  await shot("06-narrow");
  await click("对话");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await shot("07-narrow-chat");
  await scroll(".chat-feed", 0);
  await shot("11-narrow-top");
  assert.ok(await scroll(".chat-feed", 1) > 0);
  await shot("12-narrow-end");
  console.log("Real Pi SSE with fixture provider, two reviews, scrolling and reduced motion verified");
  assert.equal(await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches), true);
  if (injectFailure) {
    await resize(1440, 900);
    await click("进精剪");
    await page.locator('iframe[title="FilmCraft"]').waitFor(deadline);
    await page.locator(".editor-cover").waitFor({ state: "hidden", timeout: 70_000 });
    const lease = await page.evaluate(() => window.ave.call("cut.current", {}));
    const { restartRenderer } = await import("./helpers/renderer-crash.mjs");
    const result = await restartRenderer(app);
    assert.deepEqual(result.lease, lease);
    assert.equal(result.clips, 3 + cuts.length);
    assert.equal(result.active, null);
    console.log("Recovered the active FilmCraft lease after renderer SIGKILL and released the writer lock");
  }
  const stopped = app.waitForEvent("close", { timeout: 25_000 });
  if (injectFailure) await app.evaluate(({ BrowserWindow }) => {
    void BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("window.ave.close()").catch(() => {});
  });
  else await page.evaluate(() => window.ave.close());
  await stopped;
  app = undefined;
  const studio = await Studio.open({
    root: home, models: { local: { id: "fixture", baseUrl: model.url, vision: true } },
  });
  try {
    assert.equal((await studio.models.catalog()).preferred, "ave-local/fixture");
    const [row] = studio.listProjects();
    const p = studio.project(row.id);
    assert.equal(p.timeline.tracks[0].clips.length, 3 + cuts.length);
    assert.equal(p.branches.length, 2);
    assert.equal(p.selfReview, "pass");
    const reviews = studio.reviews(p.id, p.activeBranch);
    assert.deepEqual(reviews.map(r => r.verdict), ["refine", "pass"]);
    assert.deepEqual(reviews[0].frames, [24, 25, 26, 27]);
    assert.ok(reviews[0].frames.every(n => reviews.at(-1).frames.includes(n)));
    assert.deepEqual(reviews.at(-1).frames, evidenceFrames);
    assert.equal(reviews.at(-1).revision, p.revision);
    const main = await studio.switchBranch(p.id, p.version, p.branches[0].id);
    assert.equal(main.timeline.tracks[0].clips.length, 2);
    const document = studio.jobs(p.id).find(j => j.input.kind === "document");
    assert.equal(document.result.document.format, "fcpxml");
    assert.equal(await hash(timeline), document.result.blob.sha256);
    const exports = studio.jobs(p.id).filter(j => j.input.kind === "export");
    assert.equal(exports.length, 3);
    const frameJob = exports.find(j => j.input.options.format === "png");
    assert.deepEqual(frameJob.result.qa.still, { frame: 6, depth: 16 });
    assert.equal(await hash(snapshot), frameJob.result.blob.sha256);
    assert.equal((await readFile(snapshot))[24], 16);
    console.log("Selected program frame saved at 16 bits with matching SHA-256");
    const regional = exports.find(j => j.input.options.range);
    assert.deepEqual(regional.input.options.range, { start: 3, end: 18 });
    assert.equal(regional.input.options.quality, 89);
    assert.equal(regional.result.qa.decodedFrames, 15);
    const job = exports.find(j => !j.input.options.range && j.input.options.format === "h264");
    assert.equal(job.result.qa.decodedFrames, 72);
    assert.equal(job.input.options.burnCaptions, true);
    assert.equal(await hash(film), job.result.blob.sha256);
    assert.equal(job.input.options.captionSidecar, "srt");
    assert.equal(job.result.sidecar.cues, 1);
    assert.equal(await hash(sidecar), job.result.sidecar.blob.sha256);
    assert.match(await readFile(sidecar, "utf8"), /海风/);
    console.log("Caption sidecar and final program saved and verified independently");
    if (screens) execFileSync(binaries.ffmpeg, ["-nostdin", "-v", "error", "-y", "-ss", "0.25", "-threads", "2",
      "-i", film, "-frames:v", "1", "-threads", "1", "-f", "image2", "-update", "1", join(screens, "05-subtitle.png")],
      { timeout: 20000 });
  } finally { await studio.close(); }
  assert.equal(await hash(source), original);
  assert.deepEqual(errors, []);
  console.log("Undo, redo, approval, exported bytes, source integrity, pairing UI and shutdown verified");
} catch (error) {
  if (page && !page.isClosed()) {
    await shot("failure").catch(() => {});
    console.error("Window", page.url(), await page.locator("body").innerText({ timeout: 2000 }).then(v => v.slice(-520)).catch(() => ""));
  }
  if (errors.length) console.error(errors);
  throw error;
} finally {
  if (app) {
    const proc = app.process();
    const timer = setTimeout(() => proc.kill("SIGKILL"), 3000);
    await app.close().catch(() => {});
    clearTimeout(timer);
  }
  model.close();
  await rm(home, { recursive: true, force: true });
}
