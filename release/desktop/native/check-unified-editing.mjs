import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { _electron } from "playwright-core";
import { WebSocket } from "ws";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";

const [executablePath, ...appArgs] = process.argv.slice(2);
if (!executablePath)
  throw new Error("Pass an Electron or packaged AVE executable path");
const run = promisify(execFile);
const evidence = path.resolve(
  process.env.AVE_ACCEPTANCE_DIR ?? ".tools/unified/desktop",
);
await mkdir(evidence, { recursive: true });
const profile = await mkdtemp(path.join(evidence, "profile-"));
const directory = path.join(profile, "output");
await mkdir(directory);
const sec = (num, den = 1) => ({ num: String(num), den: String(den) });
const range = (start, duration, den = 1) => ({
  start: sec(start, den),
  duration: sec(duration, den),
});
let app, page, client, projectId, conversationId, initialDraft;
const modelReads = [],
  errors = [],
  sizes = [];

// Only the provider reply and native folder choice are deterministic. The worker,
// daemon, editor, storage, FFmpeg, QA, and desktop window are the shipped binaries.
const provider = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(parts));
    const user = messages.find((m) => m.role === "user").content;
    const frozen = JSON.parse(
      user.split("Canonical project snapshot:\n")[1].split("\n\n")[0],
    ).editing;
    assert.ok(frozen);
    modelReads.push({
      version: frozen.baseVersion,
      scope: frozen.scope,
      conversationId: frozen.conversationId,
    });
    const draft = frozen.document
      ? structuredClone(frozen.document.draft)
      : initialDraft;
    if (frozen.document) {
      assert.equal(draft.subtitleOperations[0].text, "MANUAL CAPTION");
      assert.equal(frozen.document.protectedClips[0].clipId, "clip-2");
      assert.deepEqual(frozen.scope.clipIds, ["clip-3"]);
      const last = draft.trimOperations[2];
      // Slip the source in-point. The selected and downstream programme positions stay fixed.
      last.sourceRange = { ...last.sourceRange, start: sec(1, 5) };
      draft.intent = "滑移第三段源入点五帧";
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: randomUUID(),
                  type: "function",
                  function: {
                    name: "submit_edit_plan",
                    arguments: JSON.stringify(draft),
                  },
                },
              ],
            },
          },
        ],
      }),
    );
  } catch (error) {
    errors.push(String(error));
    res.writeHead(500);
    res.end("Fixture validation failed");
  }
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));

async function launch() {
  app = await _electron.launch({
    executablePath,
    args: ["--user-data-dir=" + profile, "--use-mock-keychain", ...appArgs],
    env: {
      ...process.env,
      AVE_PLANNER_BASE_URL:
        "http://127.0.0.1:" + provider.address().port + "/v1",
    },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("后台已连接", { exact: true }).waitFor();
  const config = await page.evaluate(() => window.aveDesktop.getDaemonConfig());
  client = new AveClient({
    url: config.wsUrl,
    auth: { kind: "localOwner", token: config.ownerToken },
    WebSocketImpl: WebSocket,
    reconnect: false,
  });
  await client.connect();
}
async function close() {
  client?.close();
  await app?.close();
}
const button = (text) => page.getByRole("button", { name: text, exact: true });
const state = () => client.getEditingState({ projectId, conversationId });
async function until(read, accept, label) {
  const deadline = Date.now() + 30000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error("Timed out: " + label);
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
}
async function version(n) {
  return (await until(state, (s) => s.current?.version === n, "version " + n))
    .current;
}
async function field(label, value, v) {
  const control = page.getByLabel(label, { exact: true });
  await control.fill(value);
  await control.press("Enter");
  return version(v);
}
async function send(text) {
  const box = page.getByLabel("Agent 剪辑指令", { exact: true });
  await box.fill(text);
  await box.press("Enter");
}
async function restore(n) {
  await button("历史").click();
  const dialog = page.getByRole("dialog", { name: "版本历史" });
  await dialog
    .getByRole("button", { name: new RegExp("^v" + n + " ·") })
    .click();
  await button("从 v" + n + " 恢复为新版本").click();
}
async function pictureSample(file, time) {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-ss",
      String(time),
      "-frames:v",
      "1",
      "-vf",
      "scale=1:1",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3);
  return [...stdout];
}
async function toneSample(file, time) {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-ss",
      String(time),
      "-t",
      "0.16",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "12000",
      "-f",
      "s16le",
      "-",
    ],
    { encoding: "buffer" },
  );
  const samples = stdout.length / 2;
  assert.equal(samples, 1920);
  let power = 0,
    crossings = 0,
    previous = 0;
  for (let i = 0; i < stdout.length; i += 2) {
    const sample = stdout.readInt16LE(i);
    power += sample * sample;
    if (previous < 0 && sample >= 0) crossings++;
    previous = sample;
  }
  return { hz: crossings / 0.16, rms: Math.sqrt(power / samples) };
}
async function capture(layout, width, height) {
  await app.evaluate(
    ({ BrowserWindow, screen }, dims) => {
      const win = BrowserWindow.getAllWindows()[0];
      const display =
        screen
          .getAllDisplays()
          .find(
            (d) =>
              d.workArea.width >= dims[0] && d.workArea.height >= dims[1] + 36,
          ) ?? screen.getPrimaryDisplay();
      win.setPosition(display.workArea.x, display.workArea.y);
      win.setContentSize(...dims);
    },
    [width, height],
  );
  await page.waitForTimeout(180);
  const dimensions = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    overflow:
      document.documentElement.scrollWidth > innerWidth ||
      document.documentElement.scrollHeight > innerHeight,
  }));
  assert.equal(dimensions.overflow, false, JSON.stringify(dimensions));
  assert.deepEqual(
    [dimensions.width, dimensions.height],
    [width, height],
    "Use a display whose work area can fit the requested Electron window",
  );
  sizes.push({ layout, requested: [width, height], ...dimensions });
  await page.screenshot({
    path: path.join(evidence, layout + "-" + width + "x" + height + ".png"),
  });
}
try {
  await launch();
  // Intercept the OS dialog in the test process only. The actual trusted IPC performs the bind.
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, directory);
  const project = await page.evaluate(() =>
    window.aveDesktop.createWorkspaceProject({
      requestId: "acceptance-project",
      title: "三镜头剪辑验收",
    }),
  );
  projectId = project.projectId;
  conversationId = project.conversations[0].conversationId;
  const clips = [];
  for (const [index, color] of ["red", "green", "blue"].entries()) {
    const file = path.join(profile, color + ".mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=" + color + ":s=256x144:r=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=" + 330 * (index + 1) + ":sample_rate=48000",
      ...(color === "blue"
        ? ["-vf", "drawbox=color=white:t=fill:enable='lt(t,0.12)'"]
        : []),
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-pix_fmt",
      "yuv420p",
      file,
    ]);
    const bytes = await readFile(file);
    const asset = await new SourceImport(
      projectId,
      new File([bytes], color + ".mp4", { type: "video/mp4" }),
      randomUUID(),
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    clips.push({
      opId: "trim-" + index,
      order: String(index + 1),
      trackId: "v1",
      clipId: "clip-" + (index + 1),
      source: {
        assetId: asset.assetId,
        assetContentHash: asset.original.sha256,
        streamUid: asset.streams.find((s) => s.kind === "video").streamUid,
        probeRevision: "1",
      },
      sourceRange: range(0, 1),
      recordRange: range(index, 1),
    });
  }
  const base = await client.getProject(projectId);
  initialDraft = {
    schemaVersion: "video.edit-plan/v1",
    projectId,
    baseTimelineRevision: base.revision,
    baseAssetManifestHash: base.baseAssetManifestHash,
    intent: "三镜头初稿",
    trimOperations: clips,
    transformOperations: [],
    audioOperations: [],
    transitionOperations: [
      {
        opId: "transition",
        order: "1",
        trackId: "v1",
        clipId: "clip-2",
        leftClipId: "clip-1",
        rightClipId: "clip-2",
        kind: "crossfade",
        duration: sec(1, 5),
      },
    ],
    subtitleOperations: [
      {
        opId: "caption",
        order: "1",
        trackId: "s1",
        clipId: "clip-2",
        cueId: "line",
        mode: "metadata",
        text: "FIRST",
        range: range(23, 10, 25),
      },
    ],
    generationRequests: [],
    externalDestinations: [],
    qaRequirements: [],
    maxCostMicros: "0",
    outputCaptionSidecar: "srt",
  };
  await client.call("video.v1.set_model_policy", {
    projectId,
    requestId: randomUUID(),
    policy: {
      provider: "local",
      modelId: "desktop-acceptance",
      stages: ["planning"],
      location: "local",
      enabled: true,
    },
  });
  await page.reload();
  await page.getByLabel("后台已连接", { exact: true }).waitFor();
  await send("用三个片段和一句字幕制作初稿");
  const first = await version(1);
  assert.equal(first.document.draft.trimOperations.length, 3);
  const player = page
    .getByRole("region", { name: "共享剪辑工程" })
    .locator("video");
  await player.waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector(".ave-shared-workspace video")?.readyState >= 2,
  );
  for (const [w, h] of [
    [1280, 800],
    [1440, 900],
    [1920, 1080],
  ])
    await capture("review", w, h);
  await button("自己剪辑").click();
  const timeline = page.getByLabel("节目时间线", { exact: true });
  await timeline.getByRole("button", { name: /green.mp4/ }).click();
  await field("片段时长（帧）", "20", 2);
  await field("字幕文字", "MANUAL CAPTION", 3);
  await field("输出增益（dB）", "-3", 4);
  await page.getByLabel("保护片段").selectOption("position");
  const manual = await version(5);
  for (const [w, h] of [
    [1280, 800],
    [1440, 900],
    [1920, 1080],
  ])
    await capture("fine", w, h);
  await timeline.getByRole("button", { name: /blue.mp4/ }).click();
  await button("让 Agent 调整这段").click();
  await send("只滑移第三段源入点五帧，保持第二段");
  await button("查看候选与差异").click();
  const beforeApply = await state();
  assert.deepEqual(beforeApply.current.document, manual.document);
  assert.equal(beforeApply.candidates[0].status, "pending");
  await page.getByLabel("候选 · 基于 v5视频", { exact: true }).waitFor();
  await button("应用修改").click();
  const applied = await version(6);
  assert.deepEqual(
    applied.document.draft.subtitleOperations,
    manual.document.draft.subtitleOperations,
  );
  await button("历史").click();
  await button("撤销上次工程修改").click();
  assert.deepEqual((await version(7)).document, manual.document);
  await button("重做工程修改").click();
  assert.deepEqual((await version(8)).document, applied.document);
  await page.keyboard.press("Escape");
  await button("已保存 · v8").waitFor();
  await page.getByLabel("节目入点（帧）").fill("0");
  await page.getByLabel("节目出点（帧）").fill("5");
  await button("预览选区").click();
  await page.getByLabel("节目入点（帧）").fill("17");
  await page.getByLabel("节目出点（帧）").fill("37");
  assert.equal(await page.getByLabel("节目入点（帧）").inputValue(), "17");
  assert.equal(await page.getByLabel("节目出点（帧）").inputValue(), "37");
  await button("预览选区").click();
  await page.waitForFunction(() => {
    const v = document.querySelector(".ave-shared-workspace video");
    return v?.readyState >= 2 && Math.abs(v.duration - 0.8) < 0.06;
  });
  const slices = await until(
    state,
    (state) =>
      state.renders.filter((item) => item.version === 8 && item.range).length >=
      2,
    "both range requests",
  );
  const slicePlans = slices.renders
    .filter((item) => item.version === 8 && item.range)
    .map((item) => item.planId);
  await until(
    () => client.getProject(projectId),
    (p) =>
      slicePlans.every((id) =>
        p.jobs.some(
          (job) => job.planId === id && job.state === "awaiting_review",
        ),
      ),
    "finished slices",
  );
  assert.ok(
    Math.abs((await player.evaluate((element) => element.duration)) - 0.8) <
      0.06,
  );
  await close();
  await launch();
  assert.deepEqual((await version(8)).document, applied.document);
  const reopened = await state();
  assert.ok(
    reopened.candidates.some(
      (item) =>
        item.candidateId === beforeApply.candidates[0].candidateId &&
        item.conversationId === conversationId &&
        item.status === "applied",
    ),
  );
  await restore(1);
  assert.deepEqual((await version(9)).document, first.document);
  await restore(8);
  assert.deepEqual((await version(10)).document, applied.document);
  await button("导出这一版").click();
  await button("确认导出 v10").click();
  const exported = await until(
    () => client.getProject(projectId),
    (p) => p.jobs.some((j) => j.kind === "export" && j.savedFile),
    "published export",
  );
  const job = exported.jobs.find((j) => j.kind === "export" && j.savedFile);
  const output = path.join(directory, job.savedFile.relativePath);
  const binding = (await state()).renders.find((r) => r.planId === job.planId);
  assert.equal(binding.version, 10);
  assert.equal(binding.purpose, "export");
  const probe = JSON.parse(
    (
      await run("ffprobe", [
        "-v",
        "error",
        "-count_frames",
        "-show_entries",
        "stream=codec_name,nb_read_frames:format=duration",
        "-of",
        "json",
        output,
      ])
    ).stdout,
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-xerror",
    "-i",
    output,
    "-f",
    "null",
    "-",
  ]);
  assert.equal(
    probe.streams.find((s) => s.codec_name === "h264").nb_read_frames,
    "65",
  );
  assert.ok(probe.streams.some((s) => s.codec_name === "aac"));
  assert.match(
    await readFile(output.replace(/\.mp4$/, ".srt"), "utf8"),
    /00:00:00,920 --> 00:00:01,320\s+MANUAL CAPTION/,
  );
  const sourceFlash = await pictureSample(path.join(profile, "blue.mp4"), 0.04);
  assert.ok(sourceFlash.every((channel) => channel > 220));
  const picture = [],
    tones = [];
  for (const [index, time] of [0.32, 1.16, 1.64].entries()) {
    const rgb = await pictureSample(output, time);
    assert.ok(
      rgb[index] > 100 &&
        rgb.every((channel, i) => i === index || channel < 20),
    );
    picture.push(rgb);
    const tone = await toneSample(output, time);
    assert.ok(Math.abs(tone.hz - (index + 1) * 330) < 10);
    tones.push(tone);
  }
  const green = await toneSample(path.join(profile, "green.mp4"), 1.16);
  const greenGainDb = 20 * Math.log10(tones[1].rms / green.rms);
  assert.ok(Math.abs(greenGainDb + 3) < 0.4);
  await page.keyboard.press("Escape");
  const focus = await page.evaluate(() => document.activeElement?.textContent);
  await button("历史").click();
  await page.keyboard.press("Escape");
  assert.equal(
    await button("历史").evaluate((el) => el === document.activeElement),
    true,
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await page.evaluate(
      () => matchMedia("(prefers-reduced-motion: reduce)").matches,
    ),
    true,
  );
  const railToggle = page.getByRole("button", {
    name: "显示或收起项目与素材",
    exact: true,
  });
  if (
    (await railToggle.isVisible()) &&
    (await railToggle.getAttribute("aria-pressed")) === "true"
  )
    await railToggle.click();
  await capture("compact", 800, 700);
  assert.deepEqual(errors, []);
  const report = {
    electron: await app.evaluate(() => process.versions.electron),
    machine: os.cpus()[0].model,
    projectId,
    conversationId,
    modelReads,
    versions: [1, 5, 6, 7, 8, 9, 10],
    output,
    probe,
    mediaChecks: { sourceFlash, picture, tones, greenGainDb },
    sizes,
    focus,
    errors,
  };
  await writeFile(
    path.join(evidence, "desktop.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  console.error("Provider reads", modelReads, errors);
  console.error(
    await page
      ?.locator("body")
      .innerText()
      .catch(() => "closed"),
  );
  if (projectId)
    console.error(
      "Run outcomes",
      JSON.stringify(
        (await client.getProject(projectId).catch(() => ({}))).planningRuns,
      ),
    );
  await page
    ?.screenshot({ path: path.join(evidence, "failure.png") })
    .catch(() => {});
  throw error;
} finally {
  await close();
  await new Promise((resolve) => provider.close(resolve));
}
