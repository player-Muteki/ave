import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright-core";
import { expect, it } from "vitest";
import { makePeopleClip, recordedWorker } from "./recorded-object-worker.js";
import { AveDaemon } from "../src/index.js";

it("selects permitted planning models and explains unavailable desktop authorization", async () => {
  await withWorkbench(async (page) => {
    await page.getByRole("tab", { name: "模型", exact: true }).click();
    const register = async (
      provider: string,
      model: string,
      location: string,
    ) => {
      await page.getByLabel("模型服务类型", { exact: true }).fill(provider);
      await page.getByLabel("规划模型名称", { exact: true }).fill(model);
      await page.getByLabel("模型位置", { exact: true }).selectOption(location);
      await page
        .getByRole("button", { name: "登记模型配置", exact: true })
        .click();
      await page
        .getByText(`${provider}/${model} (${location})`, { exact: true })
        .waitFor();
    };
    await register("local", "local-review", "local");
    await register("chatgpt", "account-review", "cloud");
    const models = page.getByLabel("当前规划模型", { exact: true });
    expect(await models.locator("option").allTextContents()).toEqual([
      "local / local-review",
    ]);
    await page
      .getByRole("button", { name: "允许项目使用云模型", exact: true })
      .click();
    await models
      .locator("option", { hasText: "chatgpt / account-review" })
      .waitFor({ state: "attached" });
    await models.selectOption({ label: "chatgpt / account-review" });
    await page.getByRole("tab", { name: "AI 助手", exact: true }).click();
    await page
      .getByLabel("Agent 剪辑指令", { exact: true })
      .fill("整理剪辑方案");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText(/规划启动失败：ChatGPT 规划需要桌面版登录/).waitFor();
    expect(await models.inputValue()).toBe(
      JSON.stringify(["chatgpt", "account-review"]),
    );
  });
}, 30_000);

async function withWorkbench(run: (page: Page, home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-browser-"));
  const daemon = await AveDaemon.create({
    aveHome: home,
    mediaWorkerTestAdapter: recordedWorker(),
  });
  try {
    const address = await daemon.start();
    const executablePath =
      process.env.AVE_TEST_CHROMIUM ??
      [
        chromium.executablePath(),
        "/usr/lib/chromium/chromium",
        "/opt/google/chrome/chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ].find(existsSync);
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(15_000);
      await page
        .context()
        .tracing.start({ screenshots: true, snapshots: true });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const url = pathToFileURL(
        path.resolve("apps/web/dist/browser/index.html"),
      );
      url.searchParams.set("wsUrl", address.wsUrl);
      url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      await page.getByLabel("后台已连接", { exact: true }).waitFor();
      await page.getByRole("textbox", { name: "项目名称" }).fill("浏览器回归");
      await page.getByRole("button", { name: "新建项目" }).click();
      await page
        .getByLabel("AVE Studio 顶栏")
        .getByText("浏览器回归", { exact: true })
        .waitFor();
      expect(
        daemon.store.projects.listProjects({
          principalId: "owner",
          role: "owner",
          projectIds: null,
        })[0]?.title,
      ).toBe("浏览器回归");
      try {
        await run(page, home);
        expect(errors).toEqual([]);
      } catch (error) {
        const output = path.resolve(".tools/redesign");
        await import("node:fs/promises").then((fs) =>
          fs.mkdir(output, { recursive: true }),
        );
        await page
          .screenshot({ path: path.join(output, "ui-failure.png") })
          .catch(() => {});
        await page
          .context()
          .tracing.stop({ path: path.join(output, "ui-failure-trace.zip") })
          .catch(() => {});
        throw error;
      }
    } finally {
      await browser.close();
    }
  } finally {
    await daemon.stop();
    await rm(home, { recursive: true, force: true });
  }
}

it("creates a project and reviews a recorded object removal in the built Chromium workbench", async () => {
  await withWorkbench(async (page, home) => {
    const clip = await makePeopleClip(home);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByRole("button", { name: /two-people.mp4/ }).waitFor();
    await page.getByRole("tab", { name: "对象编辑", exact: true }).click();
    await page.getByRole("button", { name: "新建去人/对象编辑" }).click();
    await page.getByRole("combobox", { name: "人物 1" }).selectOption("remove");
    await page.getByRole("combobox", { name: "人物 2" }).selectOption("keep");
    await page.getByRole("img", { name: "人物候选证据帧" }).first().waitFor();
    await page.getByRole("button", { name: "提交人物选择" }).click();
    await page.getByRole("img", { name: "待审核的掩码叠加图" }).waitFor();
    await page.getByRole("button", { name: "驳回并重新生成掩码" }).click();
    await page.getByRole("button", { name: "批准掩码", exact: true }).click();
    await page.getByRole("button", { name: "追踪九帧掩码" }).click();
    await page.getByLabel("追踪掩码审片").waitFor();
    await page.getByRole("button", { name: "申请整段掩码审批" }).click();
    await page.getByRole("button", { name: "批准整段掩码" }).click();
    await page.getByRole("button", { name: "提交生成方案" }).click();
    await page.getByRole("button", { name: "批准并执行" }).click();
    await page.getByText("等待审片", { exact: true }).waitFor();
  });
}, 60_000);

it("previews an imported NTSC clip and submits the default two-second trim for review", async () => {
  await withWorkbench(async (page, home) => {
    const clip = path.join(home, "ntsc.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x96:r=30000/1001",
      "-f",
      "lavfi",
      "-i",
      "sine=sample_rate=44100",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 ntsc.mp4", { exact: true }).waitFor();
    const source = page.getByLabel("素材预览");
    await source.evaluate(async (node) => {
      const video = node as HTMLVideoElement;
      video.muted = true;
      await video.play();
    });
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[aria-label="素材预览"]',
      );
      return video && video.videoWidth === 160 && video.currentTime > 0;
    });
    await page.reload();
    await page.getByRole("button", { name: /ntsc\.mp4/ }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLVideoElement>('video[aria-label="素材预览"]')
          ?.videoWidth === 160,
    );
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    await page.getByText(/实际时长 2\.002 秒/).waitFor();
    await page.getByRole("button", { name: "批准并执行" }).click();
    await page.getByText("等待审片", { exact: true }).waitFor();
    await page.getByRole("button", { name: "校验并加载成片" }).click();
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[controls]:not([aria-label="素材预览"])',
      );
      return (
        video &&
        video.videoWidth === 640 &&
        video.videoHeight === 360 &&
        Math.abs(video.duration - 2.002) < 0.001
      );
    });
    await page.getByRole("tab", { name: "源素材", exact: true }).click();
    await page.getByLabel("时长秒数").fill("0.034");
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    await page.getByText(/实际时长 0\.033367 秒/).waitFor();
    const previewApproval = page.getByRole("article", {
      name: "预览方案 · 待确认",
    });
    await previewApproval.getByRole("button", { name: "批准并执行" }).click();
    await page.getByText("等待审片", { exact: true }).nth(1).waitFor();
  });
}, 60_000);

it("drives the NLE dual-monitor timeline, waveform analysis, and Agent slash-command composer", async () => {
  await withWorkbench(async (page, home) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByLabel("AVE Studio 顶栏").waitFor();
    await page.getByLabel("素材范围时间线").waitFor();
    await page.getByLabel("Agent 对话与审批面板").waitFor();

    const clip = path.join(home, "studio-demo.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=320x180:r=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 studio-demo.mp4", { exact: true }).waitFor();

    // Extract real audio waveform onto A1 track via Agent composer slash command
    const composer = page.getByLabel("Agent 剪辑指令");
    await composer.fill("/waveform");
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByLabel("音频波形图").waitFor();

    // Submit trim plan and approve directly through Agent composer slash commands
    await composer.fill("/trim 0.4 1.6 保留中段一点六秒");
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByText(/实际时长 1\.6 秒/).waitFor();
    await composer.fill("/approve");
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByText("等待审片", { exact: true }).waitFor();

    // Inspect QA & Artifacts in right monitor tab
    await page.getByRole("tab", { name: "QA 与产物" }).click();
    await page.getByText(/产物清单/).waitFor();

    // Load rendered candidate and verify 50/50 Comparison Split View + AudioMeter
    await page.getByRole("button", { name: "校验并加载成片" }).click();
    await page.getByText("文件与声音检查", { exact: true }).click();
    await page.getByLabel("音频电平与响度表").waitFor();
    await page.getByRole("button", { name: "对比 Split" }).click();
    await page.getByLabel("原片与成片分屏对比").waitFor();
    await page.getByRole("button", { name: "对比 Split" }).click();

    // Verify Composer @mention autocomplete + ArrowUp history recall
    await composer.fill("@studio");
    await page.getByRole("listbox", { name: "自动补全建议" }).waitFor();
    await composer.press("Tab");
    expect(await composer.inputValue()).toContain("@studio-demo");
    await composer.fill("");
    await composer.press("ArrowUp");
    expect(await composer.inputValue()).toBe("/approve");

    // Verify Timeline marker, snapping toggle, and resize handles
    await page.getByRole("button", { name: "+标记" }).click();
    await page.getByText("1M", { exact: true }).waitFor();
    await page.getByRole("separator", { name: "调整左侧素材栏宽度" }).waitFor();

    // Command palette opens via topbar button, supports Tab & ArrowDown, closes on Escape
    await page.getByRole("button", { name: "命令 ⌘K" }).click();
    await page.getByRole("dialog", { name: "命令面板" }).waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await page
      .getByRole("dialog", { name: "命令面板" })
      .waitFor({ state: "hidden" });
  });
}, 60_000);

/** Page object for the real-daemon delivery flow; no model or render interception. */
class StudioReviewPage {
  constructor(readonly page: Page) {}
  async approve(purpose: string) {
    await this.page
      .getByRole("article", { name: `${purpose} · 待确认` })
      .getByRole("button", { name: "批准并执行", exact: true })
      .click();
  }
  async importVideo(file: string) {
    await this.page.locator('input[type="file"]').setInputFiles(file);
    await this.page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[aria-label="素材预览"]',
      );
      return video && video.readyState >= 2 && !video.seeking;
    });
  }
}

it("locates real plan ranges, synchronizes comparison and delivers a verified MP4 through the UI", async () => {
  await withWorkbench(async (page, home) => {
    const studio = new StudioReviewPage(page);
    const clip = path.join(home, "delivery.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=320x180:r=25",
      "-f",
      "lavfi",
      "-i",
      "sine=sample_rate=48000",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      clip,
    ]);
    await studio.importVideo(clip);
    await page.getByLabel("开始秒数").fill("0.4");
    await page.getByLabel("时长秒数").fill("1.6");
    await page
      .getByRole("button", { name: "提交裁剪方案", exact: true })
      .click();
    const approval = page.getByRole("article", { name: "预览方案 · 待确认" });
    await approval
      .getByRole("button", { name: "定位修改", exact: true })
      .click();
    await page
      .getByRole("button", { name: "方案范围 0.40 至 2.00 秒", exact: true })
      .waitFor();
    await studio.approve("预览方案");
    await page.getByText("等待审片", { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "校验并加载成片", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')
          ?.readyState! >= 2,
    );
    await page.getByRole("button", { name: "对比 Split", exact: true }).click();
    await page.getByLabel("成片预览", { exact: true }).evaluate((node) => {
      (node as HTMLVideoElement).currentTime = 0.5;
    });
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[aria-label="同步原片对比"]',
      );
      return video && Math.abs(video.currentTime - 0.9) < 0.07;
    });
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    const settings = page.getByRole("dialog", {
      name: "应用设置",
      exact: true,
    });
    await settings
      .getByText("注册配置不是 GPU 运行证明", { exact: false })
      .waitFor();
    expect(await page.getByText("GPU Ready", { exact: true }).count()).toBe(0);
    await page.keyboard.press("Escape");
    expect(
      await page
        .getByRole("button", { name: "应用设置", exact: true })
        .evaluate((el) => el === document.activeElement),
    ).toBe(true);
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const delivery = page.getByRole("dialog", {
      name: "审片与导出",
      exact: true,
    });
    await delivery
      .getByRole("button", { name: "批准并执行", exact: true })
      .click();
    await delivery.getByText("等待交付确认", { exact: true }).waitFor();
    expect(
      await delivery
        .locator(".ave-delivery-row")
        .filter({ hasText: "成片渲染" })
        .getByRole("button", { name: "查看处理结果", exact: true })
        .count(),
    ).toBe(0);
    await delivery
      .getByRole("button", { name: "批准并执行", exact: true })
      .click();
    const save = delivery.getByRole("button", { name: /^保存导出文件/ });
    await save.waitFor();
    await delivery
      .getByText("此渲染记录已获交付批准；导出文件见交付任务。", {
        exact: true,
      })
      .waitFor();
    const download = page.waitForEvent("download");
    await save.click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^AVE-.+\.mp4$/);
    const exported = path.join(home, "verified-export.mp4");
    await file.saveAs(exported);
    const { stdout } = await promisify(execFile)("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,codec_name",
      "-of",
      "json",
      exported,
    ]);
    const probe = JSON.parse(stdout);
    expect(Number(probe.format.duration)).toBeCloseTo(1.6, 2);
    expect(
      probe.streams.map((s: { codec_name: string }) => s.codec_name),
    ).toEqual(["h264", "aac"]);
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-i",
      exported,
      "-f",
      "null",
      "-",
    ]);
  });
}, 120_000);
