import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron } from "playwright-core";

const profile = await mkdtemp(path.join(os.tmpdir(), "ave-manual-desktop-"));
let app;
try {
  app = await _electron.launch({
    executablePath: process.argv[2],
    args: ["--user-data-dir=" + profile, ...process.argv.slice(3)],
    timeout: 30000,
  });
  const page = await app.firstWindow();
  page.on("console", message => {
    if (message.type() === "error") console.error(message.text());
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.getByLabel("后台已连接", { exact: true }).waitFor();
  const openLegacy = async () => {
    const menu = page.getByLabel("显示与布局", {exact:true});
    if (!(await page.getByRole("button", {name:"旧版独立草稿",exact:true}).isVisible())) await menu.click();
    await page.getByRole("button", {name:"旧版独立草稿",exact:true}).click();
  };
  await page.getByRole("button", { name: "精剪", exact: true }).click();
  await openLegacy();
  const iframe = page.locator("iframe[title='AVE 手动剪辑']");
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.waitForFunction(() => {
    if (window.filmcraftLoad?.fatal) throw new Error(window.filmcraftLoad.fatal);
    return window.filmcraftLoad?.readyMs && !!window.filmcraft?.info();
  }, null, { timeout: 35000 });
  const info = await frame.evaluate(() => window.filmcraft.info());
  const editorUrl = new URL(frame.url());
  assert.equal(editorUrl.protocol, "ave-editor:");
  assert.equal(editorUrl.host, "local");
  assert.equal(editorUrl.pathname, "/");
  assert.match(editorUrl.hash, /^#session=[0-9a-f-]{36}$/i);
  assert.equal(await frame.title(), "AVE");
  assert.equal(await frame.evaluate(() => window.isSecureContext), true);
  assert.equal(await frame.evaluate(() => typeof window.aveDesktop), "undefined");
  const inspect = () => frame.evaluate(() => window.filmcraft.inspect());
  const before = await inspect();
  const project = await frame.evaluate(() => window.filmcraft.execute("project.inspect"));
  assert.match(project.name, /^AVE – Demo Project$/);
  const menu = await frame.evaluate(() => window.filmcraft.request("ui.menu.list", {}));
  assert.match(JSON.stringify(menu), /About AVE/);
  assert.doesNotMatch(JSON.stringify(menu), /FilmCraft|ArtCraft|Discord/i);
  assert.ok(before.activeSequence);
  const cut = await frame.evaluate(() => window.filmcraft.execute("sequence.addEditAllTracks", {
    time: 508_032_000_000,
  }));
  assert.ok(cut.cuts > 0, "the packaged editor cuts clips at the requested time");
  const edited = await frame.evaluate(() => window.filmcraft.execute("project.inspect"));
  assert.notEqual(edited.revision, project.revision);
  await frame.evaluate(() => window.filmcraft.request("ui.playback", { action: "play" }));
  await frame.waitForFunction(async (head) => (await window.filmcraft.inspect()).playhead !== head, before.playhead);
  await page.getByRole("button", { name: "审片", exact: true }).click();
  assert.equal(await iframe.isVisible(), false);
  await page.getByRole("button", { name: "精剪", exact: true }).click();
  if (!(await iframe.isVisible())) await openLegacy();
  const after = await inspect();
  assert.equal(after.activeSequence, before.activeSequence);
  assert.equal((await frame.evaluate(() => window.filmcraft.execute("project.inspect"))).revision, edited.revision);
  assert.equal(after.playback.playing, false);
  assert.equal(info.opfs, true);
  if (process.env.AVE_DESKTOP_SCREENSHOT) {
    await page.screenshot({ path: process.env.AVE_DESKTOP_SCREENSHOT });
  }
  await page.getByRole("button", { name: "返回共享工程", exact: true }).click();
  assert.equal(await iframe.isVisible(), false);
  await openLegacy();
  assert.equal(await iframe.isVisible(), true);
  assert.deepEqual(errors, []);
  const versions = await app.evaluate(() => process.versions.electron);
  console.log(JSON.stringify({ versions, backend: info.backend, opfs: info.opfs, playing: after.playback.playing, sameSequence: true }));
} finally {
  await app?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}
