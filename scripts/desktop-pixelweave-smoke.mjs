import { _electron as electron } from "playwright-core";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import assert from "node:assert/strict";

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** The same independently computed gradient as the positive service fixture. */
function gradientPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x++) {
      raw[offset++] = (x * 4) & 255;
      raw[offset++] = (y * 5) & 255;
      raw[offset++] = 128;
    }
  }
  const chunk = (type, body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const home = await mkdtemp(join(tmpdir(), "ave-pixelweave-desktop-smoke-"));
const source = join(home, "pixel-source.png");
const executablePath = process.env.AVE_SMOKE_EXECUTABLE;
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const errors = [];
let app;
let page;

async function launch() {
  const env = {
    ...process.env, AVE_HOME: home, AVE_SHOW_INACTIVE: "1", AVE_SILENT: "1", AVE_LAN: "0",
    AVE_PORT: "0", AVE_RELAY: "", AVE_HOST_NAME: "PixelWeave 烟测",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.AVE_LOCAL_MODEL;
  delete env.AVE_LOCAL_URL;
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
  if (executablePath) assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  app.context().on("page", p => p.on("pageerror", error => errors.push(error.message.slice(0, 240))));
  page = await app.firstWindow({ timeout: 30_000 });
  page.setDefaultTimeout(20_000);
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, source);
  await page.waitForFunction(() => !!window.ave);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const status = await page.evaluate(() => window.ave.status());
    if (status.connected) break;
    if (Date.now() >= deadline) throw new Error(`workstation did not connect: ${JSON.stringify(status)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function projectNamed(name) {
  return page.evaluate(async name => {
    const rows = await window.ave.call("native.project.list", {});
    return rows.find(row => row.name === name);
  }, name);
}

async function waitCandidate(id, version) {
  await page.waitForFunction(async ({ id, version }) => {
    const candidates = await window.ave.call("native.candidate.list", { project: window.__pixelProject });
    if (candidates.find(row => row.id === id)?.version !== version) return false;
    const panel = document.querySelector(".pixelweave-panel");
    if (!panel?.textContent.includes(`当前候选 v${version}`)) return false;
    return [...panel.querySelectorAll("select")].every(select => select.selectedIndex >= 0);
  }, { id, version });
}

try {
  await writeFile(source, gradientPng(64, 48), { mode: 0o444 });
  const original = await hash(source);
  await launch();

  // Use the real picker/upload first, then reference the verified CAS asset in
  // a tiny project that also has the graphic track this workflow needs.
  await page.keyboard.press("ControlOrMeta+Shift+n");
  await page.locator('dialog input[name="name"]').fill("精修媒体");
  await page.locator('dialog input[name="width"]').fill("64");
  await page.locator('dialog input[name="height"]').fill("48");
  await page.locator('dialog input[name="fps"]').fill("25");
  await page.getByRole("button", { name: "选择媒体并创建", exact: true }).click();
  await page.getByRole("button", { name: "监看", exact: true }).click();
  await page.locator(".rv-project", { hasText: "精修媒体" }).waitFor({ timeout: 30_000 });
  const imported = await projectNamed("精修媒体");
  assert.ok(imported?.id);
  const assetSha = await page.evaluate(async id => {
    const value = JSON.parse(await window.ave.call("native.project.snapshot", { project: id }));
    return value.assets[0].sha256;
  }, imported.id);
  assert.equal(assetSha, original);

  const { project, candidate } = await page.evaluate(async sha => {
    const value = {
      format: "ave", schemaVersion: 1,
      assets: [{ id: "A", sha256: sha, videoTimeBase: [1, 25], geometry: {
        codedSize: [64, 48], rotation: 0, pixelAspect: [1, 1],
      } }],
      fonts: [],
      sequence: {
        id: "seq", size: [64, 48], fps: [25, 1], audioRate: 48000,
        tracks: [
          { id: "main-av", kind: "linked-av", clips: [
            { id: "take", assetId: "A", sourcePts: [0, 1], frames: [0, 1] },
          ] },
          { id: "graphics", kind: "graphic", layers: [] },
        ],
      },
      constraints: [], annotations: [], markers: [],
    };
    const project = await window.ave.call("native.project.create", {
      name: "精修面板", snapshot: JSON.stringify(value),
    });
    const candidate = await window.ave.call("native.candidate.create", {
      project: project.id, version: project.version, name: "精修候选",
    });
    window.__pixelProject = project.id;
    return { project, candidate };
  }, assetSha);

  await page.getByRole("button", { name: "监看", exact: true }).click();
  await page.locator(".rv-project", { hasText: "精修面板" }).click();
  await page.getByRole("button", { name: "精修", exact: true }).click();
  await page.locator(".pixelweave-panel").waitFor();
  await page.getByText(/0\.4\.1-ave\.1/).first().waitFor();

  await page.getByRole("button", { name: "只读 observe", exact: true }).click();
  await page.getByText(/observe 已完成/).waitFor();
  await waitCandidate(candidate.id, 1);

  await page.getByLabel("目的", { exact: true }).fill("烟测矢量标记");
  await page.locator(".pixelweave-svg textarea").fill(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48">' +
    '<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>',
  );
  const authorized = page.locator(".pixelweave-region").nth(0);
  for (const [index, value] of [16, 12, 32, 24].entries()) {
    await authorized.locator("input").nth(index).fill(String(value));
  }
  const protect = page.locator(".pixelweave-region").nth(1);
  for (const [index, value] of [20, 16, 8, 8].entries()) {
    await protect.locator("input").nth(index).fill(String(value));
  }
  await page.getByLabel("边缘羽化像素", { exact: true }).fill("6");
  await page.getByLabel("匹配相机锐度与颗粒", { exact: true }).check();
  await page.getByRole("button", { name: "准备精修摘要", exact: true }).click();
  await page.getByText(/已准备审批摘要/).waitFor();
  await waitCandidate(candidate.id, 1);
  await page.getByRole("button", { name: "核准并提交到候选", exact: true }).click();
  await page.getByText(/owner 已核准并提交/).waitFor({ timeout: 20_000 });
  await waitCandidate(candidate.id, 2);

  await page.getByRole("button", { name: "convert → SVG", exact: true }).click();
  await page.getByText(/spans SVG 已绑定候选/).waitFor({ timeout: 120_000 });
  await waitCandidate(candidate.id, 3);
  await page.getByRole("button", { name: "render → PNG + audit", exact: true }).click();
  await page.getByText(/PNG 已通过独立参考 audit/).waitFor({ timeout: 120_000 });
  await waitCandidate(candidate.id, 4);
  await page.getByLabel("起始帧", { exact: true }).fill("1");
  await page.getByLabel("结束帧", { exact: true }).fill("2");
  await page.getByRole("button", { name: "放置到候选图层", exact: true }).click();
  await page.getByText(/PNG 已显式放置到候选图层/).waitFor();
  await waitCandidate(candidate.id, 5);

  const result = await page.evaluate(async ({ project, candidate }) => {
    const working = await window.ave.call("native.project.get", { project });
    const value = JSON.parse(await window.ave.call("native.candidate.snapshot", { project, candidate }));
    return {
      workingVersion: working.version,
      layers: value.sequence.tracks.flatMap(track => track.kind === "graphic" ? track.layers : []),
      panel: document.querySelector(".pixelweave-panel")?.textContent ?? "",
    };
  }, { project: project.id, candidate: candidate.id });
  assert.equal(result.workingVersion, 1);
  assert.equal(result.layers.length, 2);
  assert.deepEqual(result.layers.map(layer => layer.order).sort((a, b) => a - b), [0, 1]);
  assert.equal(result.panel.includes(home), false, "host path leaked into the panel");
  assert.equal(await hash(source), original, "original PNG changed");

  await app.close();
  app = undefined;
  await launch();
  const restored = await projectNamed("精修面板");
  assert.equal(restored.version, 1);
  const persisted = await page.evaluate(async ({ project, candidate }) => {
    const rows = await window.ave.call("native.candidate.list", { project });
    const value = JSON.parse(await window.ave.call("native.candidate.snapshot", { project, candidate }));
    return {
      version: rows.find(row => row.id === candidate)?.version,
      layers: value.sequence.tracks.flatMap(track => track.kind === "graphic" ? track.layers : []).length,
    };
  }, { project: project.id, candidate: candidate.id });
  assert.deepEqual(persisted, { version: 5, layers: 2 });
  assert.deepEqual(errors, []);
  console.log("Pixelweave desktop smoke passed: real upload, observe, feathered/camera-matched owner prepare/commit with verify+audit, convert, render+independent audit, explicit candidate layer and restart; working version and original PNG unchanged");
} catch (error) {
  if (page) {
    console.error("smoke: panel state at failure", await page.locator(".pixelweave-panel").textContent().catch(() => "<panel unavailable>"));
    console.error("smoke: candidate state at failure", await page.evaluate(async () => ({
      project: window.__pixelProject,
      candidates: window.__pixelProject
        ? await window.ave.call("native.candidate.list", { project: window.__pixelProject })
        : [],
    })).catch(cause => String(cause)));
  }
  console.error("smoke: page errors", errors);
  throw error;
} finally {
  if (app) await app.close().catch(() => {});
  await rm(home, { recursive: true, force: true });
}
