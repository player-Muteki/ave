import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright-core";
import { expect, it } from "vitest";
import { AveClient, downloadArtifactBytes } from "@ave/client-sdk";
import type { StartPlanningRunInput } from "@ave/contracts";
import { makePeopleClip, recordedWorker } from "./recorded-object-worker.js";
import { AveDaemon } from "../src/index.js";
import { describeDelivery } from "../../../apps/web/src/workbench-state.js";

it("keeps one project and both drafts across review and fine-edit layouts, protects inputs, and captures both native layouts", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const root = page.locator(".ave-studio");
    expect(await root.getAttribute("data-workspace")).toBe("ai");
    const clip = path.join(home, "dual-real.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25", "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "3", "-c:v", "libx264", "-c:a", "aac", clip]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 dual-real.mp4", { exact: true }).waitFor();
    const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
    await composer.fill("保留这个尚未发送的输入");
    const chat = page.getByRole("complementary", { name: "AI 对话", exact: true });
    expect(await chat.locator(":scope > .ave-pane-header").count()).toBe(0);
    expect(await chat.getByRole("tablist", { name: "Agent 面板标签" }).count()).toBe(0);
    for (const panel of ["models"] as const) {
      await openAgentPanel(page, panel);
      // The draft remains mounted under the modal and survives Escape.
      expect(await composer.inputValue()).toBe("保留这个尚未发送的输入");
      await page.keyboard.press("Tab");
      expect(await root.getAttribute("data-workspace")).toBe("ai");
      await returnToConversation(page);
      expect(await composer.inputValue()).toBe("保留这个尚未发送的输入");
    }
    expect(await page.getByRole("button", { name: "登录与模型授权", exact: true }).evaluate(el => el === document.activeElement)).toBe(true);
    await composer.press("Control+k");
    await page.getByRole("dialog", { name: "命令面板", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    expect(await composer.inputValue()).toBe("保留这个尚未发送的输入");
    // Locked Paseo light theme, including the actual composer surface and send disc.
    // These expected values come from the reference, not AVE's CSS variables.
    await expect.poll(() => page.locator(".ave-send-button").evaluate(node => getComputedStyle(node).backgroundColor)).toBe("rgb(32, 116, 74)");
    expect(await page.locator(".ave-composer").evaluate(node => getComputedStyle(node).backgroundColor)).toBe("rgb(250, 250, 250)");
    expect(await root.evaluate(node => getComputedStyle(node).backgroundColor)).toBe("rgb(255, 255, 255)");
    expect(await composer.evaluate(node => getComputedStyle(node).color)).toBe("rgb(26, 26, 30)");
    expect(await page.locator(".ave-send-button").evaluate(node => node.getBoundingClientRect().width)).toBe(28);
    await composer.press("Tab");
    expect(await root.getAttribute("data-workspace")).toBe("ai");
    await composer.focus();
    await composer.dispatchEvent("keydown", { key: "Tab", code: "Tab", isComposing: true, bubbles: true });
    expect(await root.getAttribute("data-workspace")).toBe("ai");
    const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
    const before = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
    await root.focus();
    await page.keyboard.press("F6");
    expect(await root.getAttribute("data-workspace")).toBe("manual");
    expect(await page.getByRole("navigation", { name: "应用导航", exact: true }).count()).toBe(1);
    expect(await page.locator('[data-monitor="source"] .ave-monitor-label').textContent()).toBe("源素材");
    expect(await page.locator('[data-monitor="program"] .ave-monitor-label').textContent()).toBe("成片");
    await page.getByRole("tab", { name: "属性", exact: true }).click();
    await page.getByLabel("属性裁剪长度", { exact: true }).fill("1.6");
    await page.getByRole("tab", { name: "属性", exact: true }).press("ArrowLeft");
    expect(await page.getByRole("tab", { name: "素材", exact: true }).getAttribute("aria-selected")).toBe("true");
    await page.getByRole("button", { name: "+序列", exact: true }).click();
    expect(await page.getByTestId("sequence-clip").count()).toBe(1);
    await page.getByLabel("时长秒数", { exact: true }).fill("1.2");
    await root.focus();
    await page.keyboard.press("F6");
    expect(await root.getAttribute("data-workspace")).toBe("ai");
    expect(await composer.inputValue()).toBe("保留这个尚未发送的输入");
    await page.keyboard.press("F6");
    expect(await root.getAttribute("data-workspace")).toBe("manual");
    expect(await page.getByLabel("时长秒数", { exact: true }).inputValue()).toBe("1.2");
    expect(await page.getByTestId("sequence-clip").count()).toBe(1);
    const after = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
    expect(after.revision).toBe(before.revision);
    expect(after.jobs).toEqual(before.jobs);
    expect(after.plans).toEqual(before.plans);
    await page.getByRole("button", { name: /^(应用设置|侧栏应用设置)$/ }).click();
    await page.keyboard.press("Tab");
    expect(await root.getAttribute("data-workspace")).toBe("manual");
    await page.getByLabel("F6 切换工作模式", { exact: true }).uncheck();
    await page.keyboard.press("Escape");
    await root.focus();
    await page.keyboard.press("F6");
    expect(await root.getAttribute("data-workspace")).toBe("manual");
    await page.getByRole("button", { name: "审片", exact: true }).click();
    await composer.fill("");
    await page.getByRole("button", { name: "提交裁剪方案", exact: true }).click();
    await approvePending(daemon, page);
    await waitForChainState(daemon, "preview", "awaiting_review");
    expect(await chat.locator(".ave-stream-card.approval, .ave-stream-card.job, .ave-delivery-strip").count()).toBe(0);
    await previewLatest(page);
    await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 4);
    await page.getByRole("button", { name: "播放成片", exact: true }).click();
    await expect.poll(() => page.getByLabel("成片播放位置", { exact: true }).inputValue().then(Number)).toBeGreaterThan(0);
    await page.getByRole("button", { name: "暂停成片", exact: true }).click();
    await page.getByLabel("成片播放位置", { exact: true }).press("Home");
    await mkdir(".tools/dual-workspace", { recursive: true });
    for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [800, 700]]) {
      await page.setViewportSize({ width, height });
      for (const mode of ["ai", "manual"] as const) {
        await page.getByRole("button", { name: mode === "ai" ? "审片" : "精剪", exact: true }).click();
        if (width === 800 && await page.getByLabel("项目与素材栏", { exact: true }).isVisible())
          await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `.tools/dual-workspace/${mode}-${width}x${height}.png`, animations: "disabled" });
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "审片", exact: true }).click();
    await composer.fill("仍然保留的草稿");
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByRole("button", { name: "撤销上一步", exact: true }).click();
    expect(await page.getByTestId("sequence-clip").count()).toBe(0);
    await page.getByRole("button", { name: "审片", exact: true }).click();
    expect(await composer.inputValue()).toBe("仍然保留的草稿");
    const highDpi = await page.context().browser()!.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
    try {
      await highDpi.goto(page.url());
      await highDpi.getByLabel("后台已连接", { exact: true }).waitFor();
      expect(await highDpi.evaluate(() => devicePixelRatio)).toBe(2);
      for (const name of ["审片", "精剪"]) {
        await highDpi.getByRole("button", { name, exact: true }).click();
        await highDpi.screenshot({ path: `.tools/dual-workspace/${name === "审片" ? "ai" : "manual"}-high-dpi.png`, animations: "disabled" });
      }
    } finally { await highDpi.close(); }
  }, { mediaWorkerTestAdapter: undefined });
}, 90_000);

it("docks the current conversation without covering the timeline and returns to the initiating edit", async () => {
  await withWorkbench(async (page, home) => {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const root = page.locator(".ave-studio");
    const slot = page.locator("#workspace-conversation");
    const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
    const toggle = button("AI 会话");
    const shot = async (name: string) => {
      if (!process.env.AVE_DOCK_EVIDENCE) return;
      await page.screenshot({ path: path.join(process.env.AVE_DOCK_EVIDENCE, name + ".png"), animations: "disabled" });
    };
    await page.setViewportSize({ width: 1440, height: 900 });
    const clip = path.join(home, "dock-test.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25", "-t", "3", "-c:v", "libx264", clip]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 dock-test.mp4", { exact: true }).waitFor();
    await button("审片").click();
    const reviewToggle = button("显示或收起右侧视频预览");
    const iconPath = await reviewToggle.locator("svg path").getAttribute("d");
    const reviewBox = (await reviewToggle.boundingBox())!;
    await button("精剪").click();
    expect(await toggle.innerText()).toBe("");
    expect(await toggle.locator("svg path").getAttribute("d")).toBe(iconPath);
    expect(await toggle.boundingBox()).toMatchObject({ width: reviewBox.width, height: reviewBox.height });
    const ruler = page.getByRole("slider", { name: "时间线播放头" });
    await page.getByTitle("放大时间线 (=)").click();
    const canvas = page.locator(".ave-tracks-canvas");
    const scrollOffset = () => canvas.evaluate(el => el.scrollLeft);
    await canvas.evaluate(el => { el.scrollLeft = 80; });
    expect(await scrollOffset()).toBe(80);
    const seekMidpoint = async () => {
      const box = (await ruler.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(Number(await ruler.getAttribute("aria-valuemax")) / 2, 1);
    };
    await seekMidpoint();
    const playhead = await ruler.getAttribute("aria-valuenow");
    await shot("before");
    await toggle.click();
    await expect.poll(() => root.getAttribute("data-manual-chat")).toBe("docked");
    const dock = await slot.boundingBox();
    const timeline = await page.locator(".ave-timeline").boundingBox();
    const monitor = await page.locator(".ave-monitors").boundingBox();
    expect(dock && timeline && monitor && timeline.x + timeline.width <= dock.x + 1 && monitor.x + monitor.width <= dock.x + 1).toBe(true);
    expect(await toggle.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await ruler.getAttribute("aria-valuenow")).toBe(playhead);
    expect(await scrollOffset()).toBe(80);
    await seekMidpoint();
    await composer.fill("保留这个剪辑要求");
    await shot("docked");
    await button("收起 AI 会话").click();
    await slot.waitFor({ state: "hidden" });
    await expect.poll(() => toggle.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await ruler.getAttribute("aria-valuenow")).toBe(playhead);
    expect(await scrollOffset()).toBe(80);
    await shot("returned");
    await button("登录与模型授权").click();
    await page.getByRole("dialog", { name: "模型与授权" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await slot.isVisible()).toBe(false);
    await page.locator(".ave-save-state").click();
    await page.getByRole("button", { name: /从所选素材建立/ }).click();
    const adjust = button("让 Agent 调整这段");
    await adjust.click();
    await expect.poll(() => composer.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await composer.inputValue()).toBe("保留这个剪辑要求");
    expect(await slot.locator(".ave-scope-control").innerText()).toContain("1 个片段");
    await shot("shared");
    for (const width of [1920, 1280, 851, 850, 720, 680]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => root.getAttribute("data-manual-chat")).toBe(width >= 1280 ? "docked" : "overlay");
      expect(await page.getByLabel("共享剪辑工程").isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await shot("narrow");
    await button("收起 AI 会话").click();
    await expect.poll(() => adjust.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await page.getByLabel("共享剪辑工程").isVisible()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await toggle.click();
    expect(await composer.inputValue()).toBe("保留这个剪辑要求");
    expect(await slot.locator(".ave-agent-stream-wrap").evaluate(el => getComputedStyle(el).animationName)).toBe("none");
    expect(await slot.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.left >= innerWidth / 4 && Math.abs(box.right - innerWidth) < 1 && window.scrollX === 0;
    })).toBe(true);
    await shot("phone-reduced-motion");
    await composer.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true });
    expect(await slot.isVisible()).toBe(true);
    await composer.press("Escape");
    await slot.waitFor({ state: "hidden" });
    expect(await page.locator(".ave-agent-dock").count()).toBe(1);
  });
}, 45_000);

it("freezes the queued follow-up asset and model while browsing another source", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* protocol fixture */ }
    if (++calls === 1) await gate;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "排队协议测试答复。", tool_calls: [] } }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await withWorkbench(async (page, home, daemon) => {
      for (const [name, color] of [["queue-a", "red"], ["queue-b", "blue"]]) {
        const clip = path.join(home, name + ".mp4");
        await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=160x96:r=25`, "-t", "3", "-c:v", "libx264", clip]);
        await page.locator('input[type="file"]').setInputFiles(clip);
        await page.getByText(`已导入 ${name}.mp4`, { exact: true }).waitFor();
      }
      await page.getByRole("button", { name: /^queue-a\.mp4/ }).click();
      await openAgentPanel(page, "models");
      await page.getByLabel("模型服务类型").fill("local");
      await page.getByRole("textbox", { name: "规划模型名称" }).fill("queue-fixture");
      await page.getByRole("button", { name: "登记模型配置" }).click();
      await expect.poll(() => page.locator(".ave-model-picker").textContent()).toContain("queue-fixture");
      await returnToConversation(page);
      const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
      await composer.fill("检查当前原素材");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("button", { name: "停止", exact: true }).waitFor();
      await page.getByRole("button", { name: /^queue-b\.mp4/ }).click();
      await composer.fill("下一轮仍然处理这段素材");
      await composer.press("Alt+Enter");
      release();
      const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
      await expect.poll(() => daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal()).planningRuns?.filter(run => run.state === "settled").length).toBe(2);
      const snapshot = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
      const original = snapshot.assets.find(asset => asset.displayName === "queue-a.mp4")!;
      expect(snapshot.planningRuns!.map(run => run.scope?.assetId)).toEqual([original.assetId, original.assetId]);
      expect(snapshot.planningRuns!.map(run => run.model?.id)).toEqual(["queue-fixture", "queue-fixture"]);
      expect(calls).toBe(2);
    }, { planner: { baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`, model: "queue-fixture" }, mediaWorkerTestAdapter: undefined });
  } finally {
    release();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, 60_000);

it("keeps real preview history separate from protocol-fixture answers and restores terminal feedback", async () => {
  // This Provider is a protocol fixture, not evidence of real online AI inference.
  let mode: "text" | "empty" | "failure" = "text";
  let calls = 0;
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the completion request */ }
    calls += 1;
    if (mode === "failure") { res.writeHead(500).end("fixture provider failure"); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: mode === "text" ? "协议测试答复：请补充人物参考素材，当前没有提交生成方案。" : "", tool_calls: [] } }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address() as { port: number };
  try {
    await withWorkbench(async (page, home, daemon) => {
      const clip = path.join(home, "requests.mp4");
      await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25", "-t", "3", "-c:v", "libx264", clip]);
      await page.locator('input[type="file"]').setInputFiles(clip);
      await page.getByText("已导入 requests.mp4", { exact: true }).waitFor();
      await page.getByRole("button", { name: "提交裁剪方案" }).click();
      await approvePending(daemon, page);
      await waitForChainState(daemon, "preview", "awaiting_review");
      await previewLatest(page);
      await openAgentPanel(page, "models");
      await page.getByLabel("模型服务类型").fill("local");
      await page.getByRole("textbox", { name: "规划模型名称" }).fill("protocol-fixture");
      await page.getByRole("button", { name: "登记模型配置" }).click();
      await expect.poll(() => page.locator(".ave-model-picker").textContent()).toContain("protocol-fixture");
      await returnToConversation(page);
      const prompt = "在这个两秒的视频里面 P 一个人";
      const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
      await composer.fill(prompt);
      expect(await page.locator(".ave-composer .ave-warning").count()).toBe(0);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "请先确认修改原素材选区" }).waitFor();
      expect(await composer.inputValue()).toBe(prompt);
      expect(calls).toBe(0);
      await page.getByRole("button", { name: "确认使用原素材选区" }).click();
      await page.getByRole("button", { name: "发送", exact: true }).click();
      const answer = "协议测试答复：请补充人物参考素材，当前没有提交生成方案。";
      await page.getByText(answer, { exact: true }).waitFor();
      const current = page.getByRole("article", { name: "剪辑请求", exact: true }).last();
      expect(await current.locator(".ave-warning, .ave-technical").count()).toBe(0);
      expect(await current.locator('.ave-stream-card.job, .ave-stream-card.approval').count()).toBe(0);
      expect(await current.getByTestId("delivery-strip").count()).toBe(0);
      expect(await composer.inputValue()).toBe("");
      const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
      const saved = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
      await expect(daemon.planner.startRun({ requestId: "stale-context", projectId: project.projectId,
        model: { provider: "local", id: "protocol-fixture" }, prompt: "不应发起推理",
        objectEditScope: { assetId: saved.assets[0]!.assetId, expectedRevision: "0", sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } } },
      }, daemon.ownerPrincipal())).rejects.toThrow("项目版本已变化");
      expect(saved.planningRuns!.at(-1)!.scope?.sourceRange.duration).toEqual({ num: "2", den: "1" });
      const firstRunId = saved.planningRuns!.at(-1)!.runId;
      await page.reload();
      await page.getByText(answer, { exact: true }).waitFor();
      expect(await page.locator(`[data-request-id="${firstRunId}"]`).count()).toBe(1);
      expect(calls).toBe(1);
      mode = "empty";
      await composer.fill("协议测试：结束但不给出方案");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByText(/规划已结束，尚未收到可确认的结果/).waitFor();
      mode = "failure";
      await composer.fill("协议测试：服务失败");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("article", { name: "剪辑请求", exact: true }).last().getByText("规划失败", { exact: true }).waitFor();
      expect(await page.getByRole("article", { name: "剪辑请求", exact: true }).last().locator('.ave-badge.ok').count()).toBe(0);
      await pollUntil(
        30_000,
        () =>
          latestSnapshot(daemon).approvals.some(
            (approval) => approval.purpose === "final" && approval.status === "pending",
          ),
        "成片渲染 pending approval",
      );
      await page.getByRole("button", { name: "导出", exact: true }).click();
      const review = page.getByRole("dialog", { name: "审片与导出", exact: true });
      await review.waitFor();
      await review.locator(".ave-delivery-row").filter({ hasText: "成片渲染" }).first().waitFor();
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
    }, { planner: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "protocol-fixture" }, mediaWorkerTestAdapter: undefined });
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, 60_000);

it("checks real-media request layout at desktop sizes, narrow width and high DPI", async () => {
  await withWorkbench(async (page, home, daemon) => {
    const clip = path.join(home, "layout-real.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25", "-t", "3", "-c:v", "libx264", clip]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 layout-real.mp4", { exact: true }).waitFor();
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    await approvePending(daemon, page);
    await waitForChainState(daemon, "preview", "awaiting_review");
    await previewLatest(page);
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState! >= 2);
    await mkdir(".tools/request-workbench", { recursive: true });
    for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [800, 700]]) {
      await page.setViewportSize({ width, height });
      if (width === 800) {
        if (await page.getByLabel("项目与素材栏", { exact: true }).isVisible())
          await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
      }
      await page.getByLabel("后台已连接", { exact: true }).waitFor({ state: "attached" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
      await page.screenshot({ path: `.tools/request-workbench/real-preview-${width}x${height}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    if (!await page.getByLabel("项目与素材栏", { exact: true }).isVisible()) await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
    await page.getByRole("button", { name: /^(应用设置|侧栏应用设置)$/ }).click();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    expect(await page.getByRole("button", { name: /^(应用设置|侧栏应用设置)$/ }).evaluate(node => node === document.activeElement)).toBe(true);
    const highDpi = await page.context().browser()!.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
    try {
      await highDpi.goto(page.url());
      await previewLatest(highDpi);
      await highDpi.getByLabel("成片预览", { exact: true }).waitFor({ state: "attached" });
      expect(await highDpi.evaluate(() => window.devicePixelRatio)).toBe(2);
      await highDpi.screenshot({ path: ".tools/request-workbench/real-preview-high-dpi.png" });
    } finally { await highDpi.close(); }
  }, { mediaWorkerTestAdapter: undefined });
}, 60_000);

interface WorkbenchEndpoint { wsUrl: string; ownerToken: string }

async function withWorkbench(run: (page: Page, home: string, daemon: AveDaemon, endpoint: WorkbenchEndpoint) => Promise<void>, options: Parameters<typeof AveDaemon.create>[0] = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-browser-"));
  const daemon = await AveDaemon.create({ aveHome: home, mediaWorkerTestAdapter: recordedWorker(), ...options });
  try {
    const address = await daemon.start();
    daemon.store.projects.createProject({ requestId: "browser-reviewed-project", title: "浏览器回归", principal: daemon.ownerPrincipal() });
    const executablePath = process.env.AVE_TEST_CHROMIUM ?? [
      chromium.executablePath(), "/usr/lib/chromium/chromium", "/opt/google/chrome/chrome",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].find(existsSync);
    const browser = await chromium.launch({ executablePath });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
      url.searchParams.set("wsUrl", address.wsUrl);
      url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      // The studio bar announces the socket state through the pill's aria-label,
      // so the suite reads the semantic hook rather than the old glyph prefix.
      await page.getByLabel("后台已连接", { exact: true }).waitFor();
      // Legacy reviewed projects remain covered through the manual workbench.
      // New automatic project creation is covered separately below.
      // The studio title bar names the opened project; the rail's project list
      // folds away once a project is open, so the title is the visible proof.
      await page
        .locator('header[aria-label="AVE Studio 顶栏"]')
        .getByText("浏览器回归", { exact: true })
        .waitFor();
      expect(daemon.store.projects.listProjects({ principalId: "owner", role: "owner", projectIds: null })[0]?.title).toBe("浏览器回归");
      try {
        await run(page, home, daemon, { wsUrl: address.wsUrl, ownerToken: address.ownerToken });
      } catch (error) {
        await mkdir(".tools/dual-workspace", { recursive: true });
        await page.screenshot({ path: ".tools/dual-workspace/browser-failure.png" });
        console.error("layout diagnostic", await page.locator(".ave-timeline,.ave-timeline-toolbar,.ave-seq-band,.ave-seq-band-head,.ave-seq-strip,.ave-seq-summary,.ave-seq-remove").evaluateAll(nodes => nodes.map(node => ({className:node.className,rect:node.getBoundingClientRect().toJSON(),scrollTop:node.scrollTop,scrollLeft:node.scrollLeft,scrollHeight:node.scrollHeight}))));
        throw error;
      }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  } finally {
    await daemon.stop();
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The dock no longer carries management tabs, so job and delivery state is read
 * from the daemon snapshot the UI itself derives them from. `describeDelivery`
 * is the same pure function the dock used to render, so the expectation did not
 * move to a different truth.
 */
function latestSnapshot(daemon: AveDaemon) {
  const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
  return daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
}

async function pollUntil(timeout: number, ready: () => boolean, label: string) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out after ${timeout}ms waiting for ${label}`);
}

async function waitForJobState(daemon: AveDaemon, state: string, timeout = 120_000) {
  await pollUntil(
    timeout,
    () => latestSnapshot(daemon).jobs.some((job) => job.state === state),
    `job state ${state}`,
  );
}

async function waitForChainState(
  daemon: AveDaemon,
  purpose: "preview" | "final" | "export",
  state: string,
  timeout = 120_000,
) {
  await pollUntil(
    timeout,
    () =>
      describeDelivery(latestSnapshot(daemon)).steps.find(
        (step) => step.purpose === purpose,
      )?.state === state,
    `delivery ${purpose} → ${state}`,
  );
}

async function previewLatest(page: Page) {
  const link = page.getByRole("link", { name: "查看预览", exact: true }).first();
  if (await link.isVisible()) { await link.click(); return; }
  await page.getByRole("button", { name: "审片", exact: true }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "审片与导出", exact: true });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: /查看处理结果|查看预览|查看成片/ }).first().click();
  await dialog.waitFor({ state: "hidden" });
  const program = page.getByLabel("成片预览", { exact: true });
  await program.waitFor({ state: "attached" });
  // Loading a candidate fills the pane; the pane itself still follows the layout
  // toggle, so reveal it the way an operator would.
  if (!(await program.isVisible())) {
    await page.locator(".ave-topbar").getByRole("button", { name: /^显示或收起右侧/ }).click();
  }
  await program.waitFor();
}

/**
 * The dock renders each run's approvals, jobs and delivery strip inline, in both
 * layouts. Manual mode keeps the whole dock hidden until the topbar toggle shows
 * it, so every reader of those cards starts from the same place.
 */
async function showAgentDock(page: Page) {
  const slot = page.locator(".ave-agent-slot");
  if (!(await slot.isVisible())) {
    await page.getByRole("button", { name: "AI 会话", exact: true }).click();
    await slot.waitFor();
  }
}

/** Model management stayed, as the dialog the account entry opens. */
async function openAgentPanel(page: Page, panel: "approvals" | "jobs" | "models") {
  if (panel === "models") {
    await page.getByRole("button", { name: "登录与模型授权", exact: true }).click();
    await page.getByRole("dialog", { name: "模型与授权", exact: true }).waitFor();
    return;
  }
  await showAgentDock(page);
}

async function returnToConversation(page: Page) {
  const dialog = page.getByRole("dialog", { name: /^模型与授权$/ });
  if (await dialog.isVisible()) { await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); }
  if (await page.locator(".ave-studio").getAttribute("data-workspace") === "manual") {
    await page.getByRole("button", { name: "审片", exact: true }).click();
  }
}

const PURPOSE_KEY: Record<string, "preview" | "final" | "export"> = {
  预览方案: "preview",
  成片渲染: "final",
  导出交付: "export",
};

/**
 * Approve through the review dialog the 导出 button opens: it is the surface that
 * still lists the whole pending queue after the dock's tabs were removed. The
 * click is confirmed against the daemon, not against a disappearing DOM row.
 */
async function approvePending(daemon: AveDaemon, page: Page, purpose = "预览方案") {
  const key = PURPOSE_KEY[purpose]!;
  await page.getByRole("button", { name: "审片", exact: true }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "审片与导出", exact: true });
  await dialog.waitFor();
  const row = dialog.locator(".ave-delivery-row").filter({ hasText: purpose }).first();
  await row.getByRole("button", { name: "批准并执行", exact: true }).click();
  await pollUntil(
    60_000,
    () =>
      !latestSnapshot(daemon).approvals.some(
        (approval) => approval.purpose === key && approval.status === "pending",
      ),
    `${purpose} approved`,
  );
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}

it("creates a project and reviews a recorded object removal in the built Chromium workbench", async () => {
  await withWorkbench(async (page, home, daemon) => {
    const clip = await makePeopleClip(home);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByRole("button", { name: /two-people.mp4/ }).waitFor();
    // The object workflow lives on its own monitor tab, so the suite opens it
    // instead of assuming the toolbar is always mounted.
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByRole("tab", { name: /^对象编辑/ }).click();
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
    await approvePending(daemon, page);
    await waitForJobState(daemon, "awaiting_review");
  });
}, 60_000);

it("previews an imported NTSC clip and submits the default two-second trim for review", async () => {
  await withWorkbench(async (page, home, daemon) => {
    const clip = path.join(home, "ntsc.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=30000/1001",
      "-f", "lavfi", "-i", "sine=sample_rate=44100", "-t", "3", "-c:v", "libx264", "-c:a", "aac", clip]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 ntsc.mp4", { exact: true }).waitFor();
    const source = page.getByLabel("素材预览");
    await source.evaluate(async node => {
      const video = node as HTMLVideoElement;
      video.muted = true;
      await video.play();
    });
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('video[aria-label="素材预览"]');
      return video && video.videoWidth === 160 && video.currentTime > 0;
    });
    await page.reload();
    await page.getByRole("button", { name: /ntsc\.mp4/ }).waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>('video[aria-label="素材预览"]')?.videoWidth === 160);
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    await page.getByText(/实际时长 2\.002 秒/).waitFor();
    await approvePending(daemon, page);
    await waitForChainState(daemon, "preview", "awaiting_review");
    await previewLatest(page);
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]');
      return video && video.videoWidth === 640 && video.videoHeight === 360 && Math.abs(video.duration - 2.002) < 0.001;
    });
    // Loading a candidate moves the monitor to the cut, so the suite returns to
    // the source pane before re-authoring the trim.
    await page.getByRole("button", { name: /^ntsc\.mp4/ }).click();
    await page.getByLabel("时长秒数").fill("0.034");
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    await page.getByText(/实际时长 0\.033367 秒/).waitFor();
    await approvePending(daemon, page);
    // The second submit adds its own render: two jobs now wait for review.
    await pollUntil(
      120_000,
      () =>
        latestSnapshot(daemon).jobs.filter((job) => job.state === "awaiting_review")
          .length >= 2,
      "two previews awaiting review",
    );
  });
}, 60_000);

it("delivers the cut end to end: preview, final, export, and a saved file", async () => {
  await withWorkbench(async (page, home, daemon) => {
    const clip = path.join(home, "deliver.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 deliver.mp4", { exact: true }).waitFor();

    // 1. The default two-second trim becomes a preview job through the same gate
    //    every other action uses.
    await page.getByRole("button", { name: "提交裁剪方案" }).click();
    const chainState = (purpose: "preview" | "final" | "export") =>
      describeDelivery(latestSnapshot(daemon)).steps.find(
        (item) => item.purpose === purpose,
      )!.state;
    await waitForChainState(daemon, "preview", "awaiting_approval");
    expect(chainState("preview")).toBe("awaiting_approval");
    expect(chainState("final")).toBe("idle");
    expect(chainState("export")).toBe("idle");

    await approvePending(daemon, page);
    await waitForChainState(daemon, "preview", "awaiting_review", 60_000);

    // 2. Reviewing the candidate unlocks delivery: approving `final` renders the
    //    full-resolution cut.
    await previewLatest(page);

    // 2b. The loaded candidate arms the source/program comparison: seeking the cut
    //     seeks the original to the same instant of the plan range.
    await page.waitForFunction(
      () => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2,
      undefined,
      { timeout: 30_000 },
    );
    await page.getByRole("button", { name: "分屏对比", exact: true }).click();
    await page.getByLabel("成片预览", { exact: true }).evaluate((node) => {
      (node as HTMLVideoElement).currentTime = 0.5;
    });
    await page.waitForFunction(() => {
      const source = document.querySelector<HTMLVideoElement>('video[aria-label="同步原片对比"]');
      return Boolean(source) && Math.abs(source!.currentTime - 0.5) < 0.07;
    });

    // 2c. Settings is a real modal: registration is never dressed up as a GPU run
    //     proof, Escape closes it, and focus returns to the trigger.
    const settingsTrigger = page.getByRole("button", { name: /^(应用设置|侧栏应用设置)$/ });
    await settingsTrigger.click();
    const settings = page.getByRole("dialog", { name: "应用设置", exact: true });
    await settings.getByText("注册配置不是 GPU", { exact: false }).first().waitFor();
    expect(await page.getByText("GPU Ready", { exact: true }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    expect(await settingsTrigger.evaluate((el) => el === document.activeElement)).toBe(true);

    await approvePending(daemon, page, "成片渲染");
    await waitForChainState(daemon, "final", "awaiting_delivery", 90_000);

    // 3. Delivery is its own approval; approving it writes the export artifact.
    await approvePending(daemon, page, "导出交付");
    await waitForChainState(daemon, "export", "ready", 90_000);
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const saveDialog = page.getByRole("dialog", { name: "审片与导出", exact: true });
    await saveDialog.waitFor();
    const save = saveDialog.getByRole("button", { name: /^保存导出文件/ }).first();
    await save.waitFor({ timeout: 90_000 });
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    expect(download.suggestedFilename()).toMatch(/^AVE-[0-9a-z]+\.mp4$/);
    await page.keyboard.press("Escape");
    await saveDialog.waitFor({ state: "hidden" });
    // The chain lands on the same truth the file proves.
    expect(chainState("export")).toBe("ready");
    expect(chainState("preview")).toBe("ready");
    expect(chainState("final")).toBe("ready");
    const saved = path.join(home, "delivered.mp4");
    await download.saveAs(saved);

    // 4. What landed on disk is the approved two-second cut at source resolution.
    const { stdout } = await promisify(execFile)("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", saved,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ width: number; height: number; avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.width).toBe(320);
    expect(probed.streams[0]!.height).toBe(180);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
  });
}, 180_000);

it("drives the NLE dual-monitor timeline, waveform analysis, and Agent slash-command composer", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByLabel("AVE Studio 顶栏").waitFor();
    await page.getByLabel("AI 对话", { exact: true }).waitFor();
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByLabel("多轨非线性时间线").waitFor();
    await page.getByRole("button", { name: "审片", exact: true }).click();

    const clip = path.join(home, "studio-demo.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 studio-demo.mp4", { exact: true }).waitFor();

    // Extract real audio waveform onto A1 track via Agent composer slash command
    const composer = page.getByLabel("Agent 剪辑指令");
    await composer.fill("/waveform");
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByLabel("音频波形图").waitFor();
    await page.getByRole("button", { name: "审片", exact: true }).click();

    // Submit trim plan and approve directly through Agent composer slash commands
    await composer.fill("/trim 0.4 1.6 保留中段一点六秒");
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByText(/实际时长 1\.6 秒/).waitFor();
    await composer.fill("/approve");
    await page.getByRole("button", { name: "发送" }).click();
    await waitForChainState(daemon, "preview", "awaiting_review");

    // Inspect QA & Artifacts in right monitor tab
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByRole("tab", { name: "QA 与产物" }).click();
    await page.getByText(/产物清单/).waitFor();

    // Load rendered candidate and verify 50/50 Comparison Split View + AudioMeter
    await previewLatest(page);
    // The meter is folded into 文件与声音检查 unless the operator opens it.
    await page.getByText("文件与声音检查", { exact: true }).click();
    await page.getByLabel("音频电平与响度表").waitFor();
    await page.getByRole("button", { name: "分屏对比" }).click();
    await page.getByLabel("原片与成片分屏对比").waitFor();
    await page.getByRole("button", { name: "分屏对比" }).click();

    // Verify Composer @mention autocomplete + ArrowUp history recall
    await page.getByRole("button", { name: "审片", exact: true }).click();
    await composer.fill("@studio");
    await page.getByRole("listbox", { name: "自动补全建议" }).waitFor();
    await composer.press("Tab");
    expect(await composer.inputValue()).toContain("@studio-demo");
    await composer.fill("");
    // The recall only fires once the composer state is really empty; waiting for
    // that precondition keeps the keypress from racing React's state update.
    await expect.poll(() => composer.inputValue()).toBe("");
    await composer.press("ArrowUp");
    expect(await composer.inputValue()).toBe("/approve");

    // Verify Timeline marker, snapping toggle, and resize handles in the editor.
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.getByRole("button", { name: "+标记" }).click();
    await page.getByText("1M", { exact: true }).waitFor();
    await page.getByRole("separator", { name: "调整左侧素材栏宽度" }).waitFor();

    // Command palette opens via topbar button, supports Tab & ArrowDown, closes on Escape
    await page.getByRole("button", { name: "命令 ⌘K" }).click();
    await page.getByRole("dialog", { name: "命令面板" }).waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "命令面板" }).waitFor({ state: "hidden" });
  });
}, 60_000);

it("builds a two-clip concatenation in the timeline band and submits it for approval", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    const clip = path.join(home, "sequence-demo.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 sequence-demo.mp4", { exact: true }).waitFor();

    // Append the default two-second window, then a one-second window from the same asset.
    await page.getByRole("button", { name: "+序列" }).click();
    await page.getByTestId("sequence-summary").filter({ hasText: "1 段" }).waitFor();
    await page.getByLabel("时长秒数").fill("1");
    await page.getByRole("button", { name: "+序列" }).click();
    await page.getByTestId("sequence-summary").filter({ hasText: "2 段 · 总时长 3s" }).waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(2);

    // Removal keeps the band consistent and shrinking back to one clip disables submission.
    await page.getByRole("button", { name: /移除序列第 2 段/ }).click();
    await page.getByTestId("sequence-summary").filter({ hasText: "1 段" }).waitFor();
    expect(await page.getByRole("button", { name: /提交序列/ }).isDisabled()).toBe(true);
    await page.getByLabel("时长秒数").fill("1");
    await page.getByRole("button", { name: "+序列" }).click();
    await page.getByTestId("sequence-summary").filter({ hasText: "2 段" }).waitFor();

    // The crossfade toggle rewrites the band summary and the submitted plan.
    const summary = page.getByTestId("sequence-summary");
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();
    // The kind is authored, not implied: none / blend / dip through black.
    await page.getByLabel("转场", { exact: true }).selectOption("none");
    await summary.filter({ hasText: "交叉淡化" }).waitFor({ state: "hidden" });
    await page.getByLabel("转场", { exact: true }).selectOption("fade");
    await summary.filter({ hasText: "1 个 0.4s 黑场过渡" }).waitFor();
    // The swept looks are the other two Video Transitions AVE can promise: the
    // band names them, and the plan keeps the editor's word (xfade is the
    // renderer's spelling, not the plan's).
    await page.getByLabel("转场", { exact: true }).selectOption("wipe");
    await summary.filter({ hasText: "1 个 0.4s 擦除" }).waitFor();
    await page.getByLabel("转场", { exact: true }).selectOption("slide");
    await summary.filter({ hasText: "1 个 0.4s 推入" }).waitFor();
    await page.getByLabel("转场", { exact: true }).selectOption("fadeWhite");
    await summary.filter({ hasText: "1 个 0.4s 白场过渡" }).waitFor();
    await page.getByLabel("转场", { exact: true }).selectOption("crossfade");
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();
    // The length is authored, and the summary reports the length that will be
    // applied (floored to the sequence grid, clamped to half a neighbour).
    // 0.6 s is longer than half of the 1 s clip, so it lands on the 12 frames the
    // grid can hold there — 0.48 s, the number the plan will carry, not the 0.5 s
    // the old coarse estimate printed.
    expect(await page.getByLabel("转场时长").getAttribute("max")).toBe("0.5");
    await page.getByLabel("转场时长").fill("0.6");
    await summary.filter({ hasText: "1 个 0.48s 交叉淡化" }).waitFor();
    await page.getByLabel("转场时长").fill("0.4");
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();

    // The sound takes a named curve across the cut (FilmCraft's audio
    // transitions): 等功率 holds the level through the overlap and is written,
    // 等增益 is what an absent curve already means.
    await page.getByLabel("转场音频").selectOption("constantPower");
    await summary.filter({ hasText: "音频等功率" }).waitFor();
    await page.getByLabel("转场音频").selectOption("constantGain");
    await summary.filter({ hasText: "音频等功率" }).waitFor({ state: "hidden" });
    await page.getByLabel("转场", { exact: true }).selectOption("none");
    expect(await page.getByLabel("转场音频").isDisabled()).toBe(true);
    await page.getByLabel("转场", { exact: true }).selectOption("crossfade");

    // The delivery frame is authored in the band, not implied by clip order:
    // "原素材" leaves the plan untouched, a preset lands in the summary.
    await page.getByLabel("成片尺寸").selectOption("720p");
    await summary.filter({ hasText: "成片 1280×720" }).waitFor();
    await page.getByLabel("成片尺寸").selectOption("portrait");
    await summary.filter({ hasText: "成片 1080×1920" }).waitFor();
    await page.getByLabel("成片尺寸").selectOption("source");
    await summary.filter({ hasText: "成片 " }).waitFor({ state: "hidden" });
    // How the picture fills that frame is a third choice (FilmCraft's
    // `ExportSettings.scaling`): it is only meaningful with an authored size, and
    // the default letterbox never shows in the summary.
    expect(await page.getByLabel("铺满").isDisabled()).toBe(true);
    await page.getByLabel("成片尺寸").selectOption("portrait");
    await page.getByLabel("铺满").selectOption("fill");
    await summary.filter({ hasText: "铺满 裁满" }).waitFor();
    await page.getByLabel("铺满").selectOption("stretch");
    await summary.filter({ hasText: "铺满 拉伸" }).waitFor();
    await page.getByLabel("铺满").selectOption("fit");
    await summary.filter({ hasText: "铺满 " }).waitFor({ state: "hidden" });
    await page.getByLabel("成片尺寸").selectOption("source");
    expect(await page.getByLabel("铺满").isDisabled()).toBe(true);

    // What the file *is* is another delivery decision (FilmCraft's
    // `Format::is_audio_only`): 纯音频 writes sound only, and the band says so.
    await page.getByLabel("交付介质").selectOption("audio");
    await summary.filter({ hasText: "纯音频交付" }).waitFor();
    await page.getByLabel("交付介质").selectOption("video");
    await summary.filter({ hasText: "纯音频交付" }).waitFor({ state: "hidden" });

    // The delivery rate is the file's, not the edit's: picking 30p re-times what is
    // written while the band keeps the 25/1 grid it is cutting on.
    await page.getByLabel("交付速率").selectOption("30");
    await summary.filter({ hasText: "交付 30p" }).waitFor();
    await summary.filter({ hasText: "25/1 fps 栅格" }).waitFor();
    await page.getByLabel("交付速率").selectOption("grid");
    await summary.filter({ hasText: "交付 30p" }).waitFor({ state: "hidden" });

    // Sound is a delivery decision too (FilmCraft's `include_audio`): unchecking it
    // says the file will have no track at all, not a quiet one.
    const audioToggle = page.getByLabel("交付带声音");
    expect(await audioToggle.isChecked()).toBe(true);
    await audioToggle.uncheck();
    await summary.filter({ hasText: "静音交付" }).waitFor();
    await audioToggle.check();
    await summary.filter({ hasText: "静音交付" }).waitFor({ state: "hidden" });

    // Loudness is the third delivery decision (FilmCraft's
    // `LoudnessNormalization`): the band authors a target, and 原样 writes nothing.
    await page.getByLabel("交付响度").selectOption("-14");
    await summary.filter({ hasText: "响度 −14 LUFS（网络）" }).waitFor();
    await page.getByLabel("交付响度").selectOption("off");
    await summary.filter({ hasText: "响度 −14 LUFS" }).waitFor({ state: "hidden" });

    // Key frames are an encoding choice of the file (FilmCraft's
    // `keyframe_distance`): "默认" leaves the plan alone, an authored interval is
    // counted in delivered frames and shown in the band.
    await page.getByLabel("关键帧间隔").selectOption("1");
    await summary.filter({ hasText: "关键帧 每 1 秒" }).waitFor();
    await page.getByLabel("关键帧间隔").selectOption("auto");
    await summary.filter({ hasText: "关键帧 每 1 秒" }).waitFor({ state: "hidden" });
    // A sound-only delivery has no picture to key: switching to it drops the
    // interval and disables the choices instead of authoring a knob it cannot honour.
    await page.getByLabel("关键帧间隔").selectOption("2");
    await summary.filter({ hasText: "关键帧 每 2 秒" }).waitFor();
    await page.getByLabel("交付介质").selectOption("audio");
    await summary.filter({ hasText: "关键帧 每 2 秒" }).waitFor({ state: "hidden" });
    expect(await page.getByLabel("关键帧间隔").inputValue()).toBe("auto");
    expect(
      await page.getByLabel("关键帧间隔").locator('option[value="4"]').getAttribute("disabled"),
    ).not.toBeNull();
    await page.getByLabel("交付介质").selectOption("video");

    // All-intra is the opposite of a keyframe interval (FilmCraft's
    // `h264_intra_only`): ticking it says every frame is an IDR, so the interval
    // choices go dark and the band says what the file is.
    const intraToggle = page.getByLabel("全帧内交付");
    expect(await intraToggle.isChecked()).toBe(false);
    await page.getByLabel("关键帧间隔").selectOption("4");
    await intraToggle.check();
    await summary.filter({ hasText: "全帧内（每帧关键帧）" }).waitFor();
    expect(await page.getByLabel("关键帧间隔").inputValue()).toBe("auto");
    expect(
      await page.getByLabel("关键帧间隔").locator('option[value="4"]').getAttribute("disabled"),
    ).not.toBeNull();
    await intraToggle.uncheck();
    await summary.filter({ hasText: "全帧内（每帧关键帧）" }).waitFor({ state: "hidden" });
    await page.getByLabel("交付介质").selectOption("audio");
    expect(await intraToggle.isDisabled()).toBe(true);
    await page.getByLabel("交付介质").selectOption("video");

    // A bitrate ceiling is the upload budget of the file (FilmCraft's
    // `max_bitrate_kbps`): 不限 writes nothing, a chosen one shows in the band,
    // and a sound-only delivery drops it like it drops the keyframe interval.
    await page.getByLabel("交付码率上限").selectOption("8000");
    await summary.filter({ hasText: "码率上限 8 Mbps" }).waitFor();
    await page.getByLabel("交付码率上限").selectOption("auto");
    await summary.filter({ hasText: "码率上限 8 Mbps" }).waitFor({ state: "hidden" });
    await page.getByLabel("交付码率上限").selectOption("4000");
    await summary.filter({ hasText: "码率上限 4 Mbps" }).waitFor();
    await page.getByLabel("交付介质").selectOption("audio");
    await summary.filter({ hasText: "码率上限 4 Mbps" }).waitFor({ state: "hidden" });
    expect(await page.getByLabel("交付码率上限").inputValue()).toBe("auto");
    await page.getByLabel("交付介质").selectOption("video");

    // The delivered pixel aspect is a signal on the file (FilmCraft's
    // `pixel_aspect`, written into the H.264 VUI), not a resize of the picture.
    await page.getByLabel("交付像素比").selectOption("4:3");
    await summary.filter({ hasText: "像素比 4:3" }).waitFor();
    await page.getByLabel("交付像素比").selectOption("auto");
    await summary.filter({ hasText: "像素比 4:3" }).waitFor({ state: "hidden" });
    await page.getByLabel("交付介质").selectOption("audio");
    expect(await page.getByLabel("交付像素比").isDisabled()).toBe(true);
    await page.getByLabel("交付介质").selectOption("video");

    // The declared H.264 level is what the file promises a decoder (FilmCraft's
    // `h264_level`): a choice shows in the band, and a sound-only delivery drops
    // it because there is no video stream to declare it on.
    await page.getByLabel("H.264 级别").selectOption("41");
    await summary.filter({ hasText: "级别 4.1" }).waitFor();
    await page.getByLabel("H.264 级别").selectOption("auto");
    await summary.filter({ hasText: "级别 4.1" }).waitFor({ state: "hidden" });
    await page.getByLabel("交付介质").selectOption("audio");
    expect(await page.getByLabel("H.264 级别").isDisabled()).toBe(true);
    await page.getByLabel("交付介质").selectOption("video");

    // How many channels the file carries is a delivery decision as well
    // (FilmCraft's `AudioSettings.channels`): the band names the fold it authored,
    // and a silent delivery has nothing to fold.
    await page.getByLabel("交付声道").selectOption("mono");
    await summary.filter({ hasText: "单声道交付" }).waitFor();
    await page.getByLabel("交付声道").selectOption("mix");
    await summary.filter({ hasText: "单声道交付" }).waitFor({ state: "hidden" });
    await page.getByLabel("交付带声音").uncheck();
    expect(await page.getByLabel("交付声道").isDisabled()).toBe(true);
    expect(await page.getByLabel("交付声道").inputValue()).toBe("mix");
    await page.getByLabel("交付带声音").check();

    // The encoder tier is authored next to the delivery size; "默认" leaves the
    // plan without a tier, so the daemon's own default stands.
    await page.getByLabel("画质").selectOption("high");
    await summary.filter({ hasText: "画质 高（CRF 18）" }).waitFor();
    await page.getByLabel("画质").selectOption("default");
    await summary.filter({ hasText: "画质 " }).waitFor({ state: "hidden" });

    // The frame grid is authored next to them (FilmCraft's Sequence Settings ▸
    // Timebase): "跟随素材" keeps the footage's rate, a choice pins it.
    await summary.filter({ hasText: "25/1 fps 栅格" }).waitFor();
    await page.getByLabel("帧率").selectOption("30");
    await summary.filter({ hasText: "30/1 fps 栅格" }).waitFor();
    await page.getByLabel("帧率").selectOption("source");
    await summary.filter({ hasText: "25/1 fps 栅格" }).waitFor();

    // The delivered slice is authored in the same row: 0.4 s in, one second long,
    // both floored to the grid (10 and 25 frames on 25 fps), and clearing the
    // fields returns the plan to the whole program.
    await page.getByLabel("成片区间起点").fill("0.4");
    await page.getByLabel("成片区间长度").fill("1");
    await summary.filter({ hasText: "区间 0.4s 起 · 1s 长" }).waitFor();
    await page.getByLabel("成片区间起点").fill("");
    await page.getByLabel("成片区间长度").fill("");
    await summary.filter({ hasText: "区间 " }).waitFor({ state: "hidden" });

    // FilmCraft's Sequence In/Out marks: untyped, they are the delivery range and
    // the typed fields still win over them. The Out point is inclusive
    // (`export_range` adds one frame), so 0.5 … 1 s on the 2.6 s dissolved program
    // delivers 0.48 s … 1 s — 14 frames, not 13.
    await page.getByLabel("成片游标").fill("0.5");
    await page.getByRole("button", { name: "标记入点" }).click();
    await page.getByTestId("sequence-marks").filter({ hasText: "入 0.5s" }).waitFor();
    await summary.filter({ hasText: "区间 0.48s 起 · 2.12s 长（入/出点）" }).waitFor();
    await page.getByLabel("成片游标").fill("1");
    await page.getByRole("button", { name: "标记出点" }).click();
    await page.getByTestId("sequence-marks").filter({ hasText: "出 1s" }).waitFor();
    await summary.filter({ hasText: "区间 0.48s 起 · 0.56s 长（入/出点）" }).waitFor();
    await page.getByLabel("成片区间起点").fill("0.4");
    await page.getByLabel("成片区间长度").fill("1");
    await summary.filter({ hasText: "区间 0.4s 起 · 1s 长（手填）" }).waitFor();
    await page.getByLabel("成片区间起点").fill("");
    await page.getByLabel("成片区间长度").fill("");
    await summary.filter({ hasText: "区间 0.48s 起 · 0.56s 长（入/出点）" }).waitFor();
    // The marks are a real draft, not a label: the daemon accepts the range and
    // measures the 2.6 s dissolved program, while the status says what the file
    // will actually be (0.56 s), so the number cannot be read as the file length.
    await page.getByTitle("按整帧序列栅格预估成片时长").click();
    await page.getByText(/序列预估输出 2\.600 秒（交付 0\.56 秒） · 2 段/).first().waitFor();
    // A mark the wrong way round says why and keeps the pair it had: two buttons
    // pressed in any order must not silently deliver a single frame.
    await page.getByLabel("成片游标").fill("0.2");
    await page.getByRole("button", { name: "标记出点" }).click();
    await page.getByText(/出点要在入点之后/).first().waitFor();
    await page.getByTestId("sequence-marks").filter({ hasText: "出 1s" }).waitFor();
    await page.getByRole("button", { name: "清除入出点" }).click();
    await page.getByTestId("sequence-marks").waitFor({ state: "hidden" });
    await summary.filter({ hasText: "区间 " }).waitFor({ state: "hidden" });

    // FilmCraft's `Track.locked`: the lock refuses every band edit — the band says
    // so, and nothing is destroyed behind the message.
    await page.getByRole("button", { name: "锁定 V1 轨道" }).click();
    await page.getByText("锁定", { exact: true }).waitFor();
    await page.getByRole("button", { name: /移除序列第 2 段/ }).click();
    await page.getByText(/V1 已锁定/).first().waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(2);
    await page.getByRole("button", { name: "清空", exact: true }).click();
    expect(await page.getByTestId("sequence-clip").count()).toBe(2);
    await page.getByRole("button", { name: /前移序列第 2 段/ }).click();
    expect(await page.getByTestId("sequence-clip").first().getAttribute("title")).toContain("#1 sequence-demo.mp4 · 2s");
    // Unlocked again, the same click does what it says.
    await page.getByRole("button", { name: "锁定 V1 轨道" }).click();
    await page.getByText("锁定", { exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /移除序列第 2 段/ }).click();
    await summary.filter({ hasText: "1 段" }).waitFor();
    await page.getByLabel("时长秒数").fill("1");
    await page.getByRole("button", { name: "+序列" }).click();
    await summary.filter({ hasText: "2 段 · 总时长 3s" }).waitFor();

    // Reordering swaps the two clips and the band relabels them in record order.
    await page.getByRole("button", { name: "前移序列第 2 段" }).click();
    expect(await page.getByTestId("sequence-clip").first().getAttribute("title")).toContain("#1 sequence-demo.mp4 · 1s");
    await page.getByRole("button", { name: "后移序列第 1 段" }).click();
    expect(await page.getByTestId("sequence-clip").first().getAttribute("title")).toContain("#1 sequence-demo.mp4 · 2s");
    expect(await page.getByRole("button", { name: "前移序列第 1 段" }).isDisabled()).toBe(true);

    // Clip gain cycles and mute latch on the second clip, and both reach the plan.
    const gainButton = page.getByRole("button", { name: "调整序列第 2 段增益" });
    expect(await gainButton.innerText()).toBe("0dB");
    await gainButton.click();
    expect(await gainButton.innerText()).toBe("-6dB");
    expect(await gainButton.getAttribute("aria-pressed")).toBe("true");
    const muteButton = page.getByRole("button", { name: "静音序列第 2 段" });
    expect(await muteButton.getAttribute("aria-pressed")).toBe("false");
    await muteButton.click();
    expect(await muteButton.getAttribute("aria-pressed")).toBe("true");

    // Speed is per clip as well (FilmCraft's `TrackItem.speed`): the ladder cycles
    // 0.5× / 1× / 2×, the block names the factor, and 1× clears it again.
    const speedButton = page.getByRole("button", { name: "调整序列第 2 段速度" });
    expect(await speedButton.innerText()).toBe("1×");
    expect(await speedButton.getAttribute("aria-pressed")).toBe("false");
    await speedButton.click();
    expect(await speedButton.innerText()).toBe("2×");
    expect(await speedButton.getAttribute("aria-pressed")).toBe("true");
    await summary.filter({ hasText: "1 段变速" }).waitFor();
    expect(await page.getByTestId("sequence-clip").nth(1).getAttribute("title")).toContain("（2×）");
    await speedButton.click();
    expect(await speedButton.innerText()).toBe("0.5×");
    await speedButton.click();
    expect(await speedButton.innerText()).toBe("1×");
    expect(await speedButton.getAttribute("aria-pressed")).toBe("false");
    await summary.filter({ hasText: "段变速" }).waitFor({ state: "hidden" });

    // The A1 strip is real: a fader that cycles and a mute latch, both carried to
    // the plan as one track operation. Solo stays disabled — with a single audio
    // track it would change nothing, and the band says so instead of pretending.
    const a1Fader = page.getByRole("button", { name: "A1 推子" });
    expect(await page.getByRole("button", { name: "A1 独奏" }).isDisabled()).toBe(true);
    expect(await a1Fader.innerText()).toBe("0dB");
    await a1Fader.click();
    expect(await a1Fader.innerText()).toBe("-6dB");
    expect(await a1Fader.getAttribute("aria-pressed")).toBe(null);
    const a1Mute = page.getByRole("button", { name: "A1 静音" });
    expect(await a1Mute.getAttribute("aria-pressed")).toBe("false");
    await a1Mute.click();
    expect(await a1Mute.getAttribute("aria-pressed")).toBe("true");
    await a1Mute.click();

    // The band authors each clip's source window: retyping the in-point and the
    // duration re-times the sequence without touching the main timeline.
    const summaryBefore = await summary.innerText();
    await page.getByRole("button", { name: "逐段", exact: true }).click();
    await page.getByTestId("sequence-ranges").waitFor();
    await page.getByLabel("第 1 段入点").fill("0.5");
    await page.getByLabel("第 1 段入点").blur();
    await page.getByLabel("第 1 段时长").fill("1");
    await page.getByLabel("第 1 段时长").blur();
    await page.getByLabel("第 2 段入点").fill("1");
    await page.getByLabel("第 2 段入点").blur();
    await page.getByLabel("第 2 段时长").fill("1.4");
    await page.getByLabel("第 2 段时长").blur();
    await summary.filter({ hasText: "总时长 2.4s" }).waitFor();
    expect(await summary.innerText()).not.toBe(summaryBefore);
    expect(await page.getByLabel("第 1 段入点").inputValue()).toBe("0.5");

    // Transitions are per cut: this join can be a hard cut, or carry a kind of
    // its own, without touching the length the band keeps for the others.
    await page.getByLabel("第 2 段前转场").selectOption("hard");
    await summary.filter({ hasText: "交叉淡化" }).waitFor({ state: "hidden" });
    await page.getByLabel("第 2 段前转场").selectOption("fade");
    await summary.filter({ hasText: "1 个 0.4s 黑场过渡" }).waitFor();
    await page.getByLabel("第 2 段前转场").selectOption("follow");
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();

    // Each cut also carries its own length (FilmCraft's `Transition.duration`):
    // the override wins over the band, and clearing it follows the band again.
    const cutLength = page.getByLabel("第 2 段转场时长");
    expect(await cutLength.inputValue()).toBe("");
    expect(await cutLength.getAttribute("placeholder")).toBe("跟随 0.4");
    await cutLength.fill("0.2");
    await cutLength.blur();
    await summary.filter({ hasText: "1 个 0.2s 交叉淡化" }).waitFor();
    await page.getByLabel("第 2 段前转场").selectOption("fade");
    await summary.filter({ hasText: "1 个 0.2s 黑场过渡" }).waitFor();
    await page.getByLabel("第 2 段前转场").selectOption("follow");
    await page.getByLabel("第 2 段转场时长").fill("");
    await page.getByLabel("第 2 段转场时长").blur();
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();
    // A cut switched to a hard cut drops its override control with the transition.
    await page.getByLabel("第 2 段前转场").selectOption("hard");
    await summary.filter({ hasText: "交叉淡化" }).waitFor({ state: "hidden" });
    expect(await page.getByLabel("第 2 段转场时长").count()).toBe(0);
    await page.getByLabel("第 2 段前转场").selectOption("follow");
    await summary.filter({ hasText: "1 个 0.4s 交叉淡化" }).waitFor();

    // A frame hold freezes the clip's picture (FilmCraft's Add Frame Hold) and is
    // refused while the clip is reversed: the band says why instead of dropping it.
    const holdButton = page.getByRole("button", { name: "定格序列第 2 段" });
    await holdButton.click();
    await summary.filter({ hasText: "1 段定格" }).waitFor();
    expect(await holdButton.getAttribute("aria-pressed")).toBe("true");
    await page.getByRole("button", { name: "反向序列第 2 段" }).click();
    await page.getByText(/定格的片段不能倒放/).first().waitFor();
    expect(await holdButton.getAttribute("aria-pressed")).toBe("true");
    await page.getByRole("button", { name: "定格序列第 2 段" }).click();
    await summary.filter({ hasText: "段定格" }).waitFor({ state: "hidden" });

    // Framing is authored per clip: a centred aspect crop plus quarter turns, and
    // the band summary counts the clips it will change.
    await page.getByLabel("第 2 段画幅").selectOption("9:16");
    expect(await page.getByLabel("第 2 段画幅").inputValue()).toBe("9:16");
    const rotate = page.getByRole("button", { name: "旋转序列第 2 段" });
    expect(await rotate.innerText()).toBe("0°");
    await rotate.click();
    expect(await rotate.innerText()).toBe("90°");
    await summary.filter({ hasText: "1 段改画幅" }).waitFor();
    expect(await page.getByTestId("sequence-clip").nth(1).getAttribute("title")).toContain("9:16 90°");

    // Captions are authored per clip on the program clock (sidecar by default),
    // and a shot carries a list of lines: one field per clip could not say what a
    // 4 s shot with two spoken beats needs, so the row is a cue list.
    await page.getByRole("button", { name: "字幕", exact: true }).click();
    await page.getByLabel("字幕模式").selectOption("metadata");
    await page.getByLabel("第 1 段第 1 句文本").fill("开场白");
    await summary.filter({ hasText: "字幕 1 条 · 侧车" }).waitFor();
    await page.getByRole("button", { name: "第 1 段加一句" }).click();
    await page.getByLabel("第 1 段第 2 句文本").fill("接着说他");
    // Each line owns a window inside its clip, so the second cue can start after
    // the first one ends instead of covering the whole shot.
    await page.getByLabel("第 1 段第 2 句起点").fill("0.6");
    await page.getByLabel("第 1 段第 2 句起点").blur();
    await page.getByLabel("第 1 段第 2 句终点").fill("0.9");
    await page.getByLabel("第 1 段第 2 句终点").blur();
    expect(await page.getByLabel("第 1 段第 2 句起点").inputValue()).toBe("0.6");
    expect(await page.getByLabel("第 1 段第 2 句终点").inputValue()).toBe("0.9");
    await page.getByLabel("第 2 段第 1 句文本").fill("第二句");
    expect(await page.getByLabel("第 1 段第 1 句文本").inputValue()).toBe("开场白");
    await summary.filter({ hasText: "字幕 3 条 · 侧车" }).waitFor();
    // Dropping a line is one edit of the band, so it leaves the other lines alone.
    await page.getByRole("button", { name: "删除第 1 段第 2 句" }).click();
    await summary.filter({ hasText: "字幕 2 条 · 侧车" }).waitFor();
    // Placement and size belong to the burn-in renderer only, so they stay
    // disabled while the sidecar is the destination.
    expect(await page.getByLabel("字幕位置").isDisabled()).toBe(true);
    expect(await page.getByLabel("字幕字号").isDisabled()).toBe(true);
    expect(await page.getByLabel("字幕颜色").isDisabled()).toBe(true);
    expect(await page.getByLabel("字幕描边").isDisabled()).toBe(true);
    expect(await page.getByLabel("字幕底色").isDisabled()).toBe(true);
    await summary.filter({ hasText: "字幕 2 条 · 侧车" }).waitFor();

    if (!(await page.locator('option[value="burn-in"]').isDisabled())) {
      await page.getByLabel("字幕模式").selectOption("burn-in");
      expect(await page.getByLabel("字幕位置").isEnabled()).toBe(true);
      await page.getByLabel("字幕位置").selectOption("top");
      await page.getByLabel("字幕字号").selectOption("large");
      // Colour and edge are burn-in knobs too, and each is its own select.
      await page.getByLabel("字幕颜色").selectOption("yellow");
      await page.getByLabel("字幕描边").selectOption("thick");
      await summary.filter({ hasText: "字幕 2 条 · 烧录顶部大·黄字·粗边" }).waitFor();
      await page.getByLabel("字幕底色").selectOption("box");
      await summary.filter({ hasText: "字幕 2 条 · 烧录顶部大·黄字·粗边·黑底" }).waitFor();
      await page.getByLabel("字幕底色").selectOption("none");
      await summary.filter({ hasText: "·黑底" }).waitFor({ state: "hidden" });
      await summary.filter({ hasText: "字幕 2 条 · 烧录顶部大" }).waitFor();
      // Back to the sidecar: the style controls close again.
      await page.getByLabel("字幕模式").selectOption("metadata");
      expect(await page.getByLabel("字幕位置").isDisabled()).toBe(true);
    }

    // Fades are authored per clip: one length drives the picture and its sound,
    // and the band counts the clips that will really fade.
    await page.getByRole("button", { name: "淡化", exact: true }).click();
    await page.getByTestId("sequence-fades").waitFor();
    const fadeIn = page.getByRole("button", { name: "第 1 段淡入" });
    expect(await fadeIn.innerText()).toBe("入 0s");
    await fadeIn.click();
    expect(await fadeIn.innerText()).toBe("入 0.2s");
    await page.getByRole("button", { name: "第 2 段淡出" }).click();
    await summary.filter({ hasText: "2 段淡化" }).waitFor();

    // The razor cuts the clip the program second falls inside: 0.5 s is inside
    // the 1 s first shot, so the band grows to three clips with the same length.
    await page.getByLabel("成片游标").fill("0.5");
    await page.getByRole("button", { name: "切开序列" }).click();
    await summary.filter({ hasText: "3 段 · 总时长 2.4s" }).waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(3);
    // A position outside the program is refused instead of splitting nothing
    // (with the band's crossfades on, the program clock is not the record clock,
    // so "past the end" is the stable refusal to assert here).
    await page.getByLabel("成片游标").fill("99");
    await page.getByRole("button", { name: "切开序列" }).click();
    await page.getByText(/剪辑点上已经是一条切缝/).waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(3);

    // Picture-in-picture rides the overlay track: a chip in the strip, a corner
    // and a size the operator cycles, and both reach the plan as v2 operations.
    await page.getByRole("button", { name: "画中画" }).click();
    await page.getByTestId("sequence-overlay").waitFor();
    await summary.filter({ hasText: "画中画 右下 33%" }).waitFor();
    await page.getByRole("button", { name: "循环画中画位置" }).click();
    await summary.filter({ hasText: "画中画 左上 33%" }).waitFor();
    await page.getByRole("button", { name: "循环画中画尺寸" }).click();
    await summary.filter({ hasText: "画中画 左上 50% @0s" }).waitFor();
    // The overlay can appear mid-program; the band reports the applied start.
    await page.getByLabel("画中画起点").fill("0.55");
    await summary.filter({ hasText: "画中画 左上 50% @0.52s" }).waitFor();
    await page.getByLabel("画中画起点").fill("0");
    // The card's edges are alpha ramps, not dim-to-black: the chips cycle
    // 0 → 0.2 → 0.5 → 1 s and the summary reads them back.
    await page.getByRole("button", { name: "画中画淡入" }).click();
    await summary.filter({ hasText: "画中画 左上 50% @0s 入0.2s" }).waitFor();
    await page.getByRole("button", { name: "画中画淡出" }).click();
    await summary.filter({ hasText: "入0.2s 出0.2s" }).waitFor();

    // Submission goes through the same approval gate as a single trim.
    await page.getByRole("button", { name: "提交序列 (3 段)" }).click();
    // 0.5 s + 0.5 s (the razored first shot) + 1.4 s, exactly as retyped above.
    await page.getByText(/序列方案已提交 · 3 段 \/ 2\.4 秒/).first().waitFor();
    await waitForChainState(daemon, "preview", "awaiting_approval");
    await approvePending(daemon, page);
    // A render wait, not a UI race: this preview carries three segments, an overlay,
    // fades and two transitions, and the suite runs another FFmpeg-heavy e2e file in
    // parallel — 30 s (Playwright's default) was observed to be short under that load.
    await waitForChainState(daemon, "preview", "awaiting_review", 90_000);
  });
}, 120_000);

it("delivers the caption list as a .srt next to the media from the band", async () => {
  await withWorkbench(async (page, home, daemon, endpoint) => {
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    const clip = path.join(home, "sidecar.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 sidecar.mp4", { exact: true }).waitFor();
    // The band submits a concatenation, so it takes two segments (the single-trim
    // controls above it are for one clip).
    await page.getByRole("button", { name: "+序列" }).click();
    await page.getByRole("button", { name: "+序列" }).click();
    const summary = page.getByTestId("sequence-summary");
    await summary.filter({ hasText: "2 段 · 总时长 4s" }).waitFor();

    // A caption file needs cues, so the control says so until one is typed.
    await page.getByRole("button", { name: "字幕", exact: true }).click();
    expect(await page.getByLabel("交付字幕文件").isDisabled()).toBe(true);
    await page.getByLabel("第 1 段第 1 句文本").fill("旁白一句");
    expect(await page.getByLabel("交付字幕文件").isDisabled()).toBe(false);
    await page.getByLabel("交付字幕文件").selectOption("srt");
    await summary.filter({ hasText: "字幕文件 SRT" }).waitFor();
    await page.getByLabel("字幕模式").selectOption("metadata");

    // Submit → preview → final → export, then the sidecar has its own button next
    // to the media download (a delivery is two files now).
    await page.getByRole("button", { name: /提交序列/ }).click();
    await waitForChainState(daemon, "preview", "awaiting_approval");
    await approvePending(daemon, page);
    await waitForChainState(daemon, "preview", "awaiting_review", 90_000);
    await previewLatest(page);
    await approvePending(daemon, page, "成片渲染");
    await waitForChainState(daemon, "final", "awaiting_delivery", 90_000);
    await approvePending(daemon, page, "导出交付");

    await waitForChainState(daemon, "export", "ready", 90_000);
    // The sidecar is the daemon's captions artifact on the delivered clock; the
    // suite reads the same bytes the UI's save button streamed, so the cue list is
    // still proven byte for byte after the dock's strip was removed.
    const finished = latestSnapshot(daemon);
    const exportJob = [...finished.jobs]
      .reverse()
      .find((job) => job.kind === "export" && job.state === "completed")!;
    const captions = exportJob.artifacts.find((artifact) => artifact.kind === "captions")!;
    const client = new AveClient({
      url: endpoint.wsUrl,
      auth: { kind: "localOwner", token: endpoint.ownerToken },
    });
    await client.connect();
    try {
      const { bytes } = await downloadArtifactBytes(client, {
        projectId: finished.projectId,
        assetId: captions.artifactId,
        revision: captions.revision,
      });
      expect(new TextDecoder().decode(bytes)).toBe(
        "1\n00:00:00,000 --> 00:00:01,600\n旁白一句\n",
      );
    } finally {
      client.close();
    }
  });
}, 180_000);

it.each(["unrestricted", "authorize overlay", "timeline changed", "model revoked"] as const)("imports a ChatGPT person PNG and resumes the original editing context (%s)", async scenario => {
  await withWorkbench(async (page, home, daemon, endpoint) => {
    const baseFile = path.join(home, "source.mp4");
    const pngFile = path.join(home, "fixture.png");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=128x72:r=20:d=2", "-c:v", "libx264", baseFile]);
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=32x32,format=gbrap,geq=r=255:g=255:b=255:a='if(lt(X,W/2),255,0)',format=rgba", "-frames:v", "1", pngFile]);
    await page.locator('input[type="file"]').setInputFiles(baseFile);
    await page.getByText("已导入 source.mp4", { exact: true }).waitFor();
    await page.getByRole("button", { name: "尚无共享序列", exact: true }).click();
    await page.getByRole("button", { name: "从所选素材建立 · source.mp4", exact: true }).click();
    await page.getByRole("button", { name: "已保存 · v1", exact: true }).waitFor();
    const { projectId, assets } = latestSnapshot(daemon);
    const owner = daemon.ownerPrincipal();
    const model = { provider: "chatgpt", id: "fixture-gpt" };
    daemon.store.projects.setProjectCloudPolicy({ projectId, requestId: "allow-test-model", allowCloudModels: true }, owner);
    const setModel = (modelId: string, enabled: boolean) => daemon.store.plans.setModelPolicy({
      projectId, requestId: modelId + (enabled ? "-enable" : "-revoke"),
      policy: { modelId, provider: "chatgpt", enabled, location: "cloud", stages: ["planning"] } }, owner);
    setModel(model.id, true);
    setModel("alternative-gpt", true);
    const { conversationId } = daemon.store.projects.createConversation({ projectId, requestId: "person-chat", title: "原编辑请求" }, owner);
    await page.evaluate(({ projectId, conversationId }) => localStorage.setItem("ave.conversation." + projectId, conversationId), { projectId, conversationId });
    const prompt = "你在前面的躺椅上接一个作者的老人，最好分辨率要和视频匹配";
    const original = { assetId: assets[0]!.assetId, expectedRevision: latestSnapshot(daemon).revision,
      sourceRange: { start: { num: "1", den: "4" }, duration: { num: "1", den: "1" } } };
    const clipId = daemon.store.projects.editing.state(projectId, owner).current!.document.draft.trimOperations[0]!.clipId;
    const editing = { baseVersion: 1, scope: { clipIds: scenario === "unrestricted" ? [] : [clipId], range: original.sourceRange } };
    const { receipt } = daemon.store.jobs.reservePlanningRun(projectId, "earlier-edit", prompt, owner, model, original, conversationId, editing);
    daemon.store.jobs.recordExternalEvent(projectId, "run.failed", { ...receipt,
      detail: "The video service could not complete the request",
      error: { code: "INTERNAL", sanitizedDetail: "The video service could not complete the request", retryable: false } }, owner);
    if (scenario === "model revoked") setModel(model.id, false);

    const continuations: StartPlanningRunInput[] = [];
    const opened: string[] = [];
    const copied: string[] = [];
    const unintendedRequests: string[] = [];
    await page.route("https://api.openai.com/**", route => {
      unintendedRequests.push("api.openai.com");
      return route.abort();
    });
    await page.exposeFunction("fixtureOpenExternal", (url: string) => { opened.push(url); });
    await page.exposeFunction("fixtureCopy", (text: string) => { copied.push(text); });
    // An older preloaded desktop may still expose its retired account operation.
    await page.exposeFunction("fixtureOldGeneration", () => {
      unintendedRequests.push("legacy generation");
      throw new Error("Unexpected image generation");
    });
    await page.exposeFunction("fixturePlan", (input: StartPlanningRunInput) => {
      continuations.push(input);
      return daemon.store.jobs.reservePlanningRun(projectId, input.requestId, input.prompt, owner, input.model,
        input.objectEditScope, input.conversationId, input.editing).receipt;
    });
    await page.addInitScript(config => {
      const bindings = window as Window & {
        fixtureOpenExternal: (url: string) => Promise<void>;
        fixtureCopy: (text: string) => Promise<void>;
        fixtureOldGeneration: () => Promise<never>;
        fixturePlan: NonNullable<Window["aveDesktop"]>["accountPlan"];
      };
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: bindings.fixtureCopy } });
      Object.assign(window, { aveDesktop: {
        getDaemonConfig: async () => config,
        accountStatus: async () => ({ account: "fixture", enabled: true, pending: false, persistent: false }),
        accountModels: async () => ["fixture-gpt", "alternative-gpt"].map(id => ({ id, name: id })),
        accountPlan: bindings.fixturePlan,
        openExternal: bindings.fixtureOpenExternal,
        generatePersonAsset: bindings.fixtureOldGeneration,
      } });
    }, { ...endpoint, aveHome: home });
    await page.reload();
    const failedRequest = page.locator(`[data-request-id="${receipt.runId}"]`);
    const trigger = failedRequest.getByRole("button", { name: "添加人物素材…", exact: true });
    const dialog = page.getByRole("dialog", { name: "人物素材", exact: true });
    await failedRequest.getByText("本轮规划中断，未提交剪辑方案。可以重新发送这条请求。", { exact: true }).waitFor();
    const picker = page.getByRole("button", { name: "选择模型", exact: true });
    await picker.click();
    await page.getByRole("menuitemradio", { name: "alternative-gpt", exact: true }).click();
    expect(await picker.innerText()).toBe("alternative-gpt");
    await trigger.click();
    expect(await dialog.getByLabel("人物描述").inputValue()).toContain(prompt);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await trigger.evaluate(button => button === document.activeElement)).toBe(true);
    expect(opened).toHaveLength(0);
    expect(copied).toHaveLength(0);
    expect(unintendedRequests).toHaveLength(0);
    await trigger.click();
    const description = "一位侧坐的老人，全身";
    await dialog.getByLabel("人物描述").fill(description);
    await dialog.getByRole("button", { name: "打开 ChatGPT", exact: true }).click();
    await expect.poll(() => opened.map(url => new URL(url).href)).toEqual(["https://chatgpt.com/"]);
    expect(copied).toHaveLength(0);
    await dialog.getByRole("button", { name: "复制人物描述", exact: true }).click();
    await expect.poll(() => copied).toEqual([description]);
    expect(continuations).toHaveLength(0);
    expect(latestSnapshot(daemon).assets).toHaveLength(1);
    const beforeImport = latestSnapshot(daemon).revision;
    const chooser = page.waitForEvent("filechooser");
    await dialog.getByRole("button", { name: "导入人物 PNG", exact: true }).click();
    await (await chooser).setFiles(pngFile);
    await expect.poll(() => latestSnapshot(daemon).assets.some(asset => asset.displayName === "fixture.png")).toBe(true);
    const afterImport = latestSnapshot(daemon);
    const foreground = afterImport.assets.find(a => a.displayName === "fixture.png")!;
    expect(foreground.streams[0]).toMatchObject({ kind: "video", still: true, width: 32, height: 32 });
    expect(continuations).toHaveLength(0);
    const continueLabel = scenario === "unrestricted" ? "使用这张图继续原编辑请求" : "允许在原时段添加叠加轨并继续";
    const continueButton = dialog.getByRole("button", { name: continueLabel, exact: true });
    await continueButton.waitFor();
    if (scenario !== "unrestricted") await dialog.getByText(/0\.25–1\.25 秒内规划人物叠加/).waitFor();
    if (scenario === "model revoked") {
      await continueButton.click();
      await dialog.getByText(/原请求的规划模型未启用/).waitFor();
      expect(continuations).toHaveLength(0);
      expect(unintendedRequests).toHaveLength(0);
      return;
    }
    if (scenario === "timeline changed") {
      daemon.store.projects.editing.change({ projectId, conversationId, requestId: "other-window",
        baseVersion: 1, action: "edit", changes: [{ kind: "protect", clipId, mode: "content" }] }, owner);
      expect(daemon.store.projects.editing.state(projectId, owner).current!.version).toBe(2);
      // Another window can advance the version before or after the renderer receives its notification.
      await dialog.evaluate((element, label) => [...element.querySelectorAll("button")].find(b => b.textContent === label)?.click(), continueLabel);
      await dialog.getByText(/^时间线版本已变化/).first().waitFor({ timeout: 5000 });
      expect(continuations).toHaveLength(0);
      expect(unintendedRequests).toHaveLength(0);
      return;
    }
    await continueButton.click();
    await dialog.waitFor({ state: "hidden" });
    expect(continuations).toHaveLength(1);
    expect(continuations[0]).toMatchObject({ projectId, conversationId, model, editing: { baseVersion: 1, scope: { clipIds: [], range: original.sourceRange } },
      objectEditScope: { ...original, expectedRevision: afterImport.revision } });
    expect(afterImport.revision).not.toBe(beforeImport);
    expect(continuations[0]!.prompt).toContain(prompt);
    expect(continuations[0]!.prompt).toContain(foreground.assetId);
    expect(unintendedRequests).toHaveLength(0);
  });
}, 90_000);

it("places an imported still picture for the still default duration, without an in-point", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    const card = path.join(home, "card.png");
    await promisify(execFile)("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=320x180:d=1",
      "-frames:v", "1", "-y", card,
    ]);
    const input = page.locator('input[type="file"]');
    const accepted = (await input.getAttribute("accept"))!.split(",");
    expect(accepted).toEqual(expect.arrayContaining(["image/png", "image/jpeg"]));
    await input.setInputFiles(card);
    await page.getByText("已导入 card.png", { exact: true }).waitFor();

    // A still has no window to trim: the band places FilmCraft's still default
    // (five seconds) on the grid, and a slideshow has no footage to borrow a rate
    // from, so the shared still grid is what the summary reports.
    await page.getByRole("button", { name: "+序列" }).click();
    const summary = page.getByTestId("sequence-summary");
    await summary.filter({ hasText: "1 段 · 总时长 5s" }).waitFor();
    await summary.filter({ hasText: "30/1 fps 栅格" }).waitFor();
    await page.getByText(/已加入序列第 1 段静态图 · 停 5 秒/).first().waitFor();
    expect(await page.getByTestId("sequence-clip").first().getAttribute("title")).toContain(
      "#1 card.png · 5s（静帧）",
    );

    // The per-segment row says 静帧 where a clip would offer a source in-point.
    await page.getByRole("button", { name: "逐段", exact: true }).click();
    await page.getByTestId("sequence-ranges").waitFor();
    expect(await page.getByLabel("第 1 段入点").count()).toBe(0);
    await page.getByTestId("sequence-ranges").getByText("静帧", { exact: true }).waitFor();
    // The length is still authored, so a still can be held for any slot.
    await page.getByLabel("第 1 段时长").fill("2");
    await page.getByLabel("第 1 段时长").blur();
    await summary.filter({ hasText: "1 段 · 总时长 2s" }).waitFor();

    // Two stills are already a submittable program on the shared grid.
    await page.getByRole("button", { name: "+序列" }).click();
    await summary.filter({ hasText: "2 段 · 总时长 7s" }).waitFor();
    expect(await page.getByRole("button", { name: /提交序列/ }).isDisabled()).toBe(false);
  });
}, 60_000);

it("unwinds and reapplies the band's named edits, including the clear that hides the band", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.getByRole("button", { name: "精剪", exact: true }).click();
    const clip = path.join(home, "undo-demo.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    await page.locator('input[type="file"]').setInputFiles(clip);
    await page.getByText("已导入 undo-demo.mp4", { exact: true }).waitFor();

    // An empty band has nothing to undo, and the toolbar says so instead of
    // hiding the control.
    expect(await page.getByRole("button", { name: "撤销上一步" }).isDisabled()).toBe(true);

    await page.getByRole("button", { name: "+序列" }).click();
    const summary = page.getByTestId("sequence-summary");
    await summary.filter({ hasText: "1 段 · 总时长 2s" }).waitFor();
    // The button names the step it would unwind, not just "undo".
    const undoButton = page.getByRole("button", { name: "撤销上一步" });
    expect(await undoButton.getAttribute("data-sequence-undo")).toBe("追加「undo-demo.mp4」");
    expect(await undoButton.getAttribute("title")).toContain("撤销上一步：追加「undo-demo.mp4」");
    await undoButton.click();
    await page.getByText(/已撤销：追加「undo-demo.mp4」/).first().waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(0);
    // Redo is a branch, not a replay: the same step comes back with the same name.
    await page.getByRole("button", { name: "重做一步" }).click();
    await page.getByText(/已重做：追加「undo-demo.mp4」/).first().waitFor();
    await summary.filter({ hasText: "1 段 · 总时长 2s" }).waitFor();

    // A second clip, then the clear: the band disappears, yet undo still holds
    // the two-clip state — that is why the buttons live in the toolbar.
    await page.getByLabel("时长秒数").fill("1");
    await page.getByRole("button", { name: "+序列" }).click();
    await summary.filter({ hasText: "2 段 · 总时长 3s" }).waitFor();
    await page.getByRole("button", { name: "清空", exact: true }).click();
    await page.getByText("序列已清空", { exact: true }).first().waitFor();
    expect(await page.getByTestId("sequence-clip").count()).toBe(0);
    expect(await page.getByRole("button", { name: "撤销上一步" }).getAttribute("data-sequence-undo")).toBe(
      "清空序列",
    );
    await page.getByRole("button", { name: "撤销上一步" }).click();
    await page.getByText(/已撤销：清空序列/).first().waitFor();
    await summary.filter({ hasText: "2 段 · 总时长 3s" }).waitFor();

    // Ctrl+Z unwinds a typed gesture in one go: both keystrokes in 时长 land in
    // one step, so one undo brings back the 2 s window rather than "2." .
    await page.getByRole("button", { name: "逐段", exact: true }).click();
    await page.getByTestId("sequence-ranges").waitFor();
    // The window is committed on blur, so each keystroke gesture ends there.
    await page.getByLabel("第 2 段时长").fill("1.5");
    await page.getByLabel("第 2 段时长").blur();
    // 1.5 s is 37.5 frames on the 25 fps grid, so the band shows what it can hold.
    await summary.filter({ hasText: "2 段 · 总时长 3.48s" }).waitFor();
    await page.getByLabel("第 2 段时长").fill("1.4");
    await page.getByLabel("第 2 段时长").blur();
    await summary.filter({ hasText: "2 段 · 总时长 3.4s" }).waitFor();
    // Pressed outside a text field, the shortcut belongs to the band.
    await summary.click();
    await page.keyboard.press("Control+z");
    await page.getByText(/已撤销：改第 2 段区间/).first().waitFor();
    await summary.filter({ hasText: "2 段 · 总时长 3s" }).waitFor();
    // Ctrl+Shift+Z redoes it; the label stays the one the step carries.
    await page.keyboard.press("Control+Shift+z");
    await page.getByText(/已重做：改第 2 段区间/).first().waitFor();
    await summary.filter({ hasText: "2 段 · 总时长 3.4s" }).waitFor();
    // A fresh edit drops the redo branch.
    await page.getByRole("button", { name: /移除序列第 2 段/ }).click();
    await summary.filter({ hasText: "1 段" }).waitFor();
    expect(await page.getByRole("button", { name: "重做一步" }).isDisabled()).toBe(true);
  });
}, 60_000);

it("selects permitted planning models and explains unavailable desktop authorization", async () => {
  await withWorkbench(async (page) => {
    await openAgentPanel(page, "models");
    const register = async (provider: string, model: string, location: string) => {
      await page.getByLabel("模型服务类型", { exact: true }).fill(provider);
      await page.getByLabel("规划模型名称", { exact: true }).fill(model);
      await page.getByLabel("模型位置", { exact: true }).selectOption(location);
      await page.getByRole("button", { name: "登记模型配置", exact: true }).click();
      await page.getByText(`${provider}/${model} (${location})`, { exact: true }).waitFor();
    };
    await register("local", "local-review", "local");
    await register("chatgpt", "account-review", "cloud");
    await returnToConversation(page);
    const models = page.getByRole("button", { name: "选择模型", exact: true });
    await models.click();
    expect(await page.getByRole("menuitemradio", { name: "local-review", exact: true }).count()).toBe(1);
    expect(await page.getByRole("menuitemradio", { name: "account-review", exact: true }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await openAgentPanel(page, "models");
    await page.getByRole("button", { name: "允许项目使用云模型", exact: true }).click();
    await returnToConversation(page);
    await models.click();
    await page.getByRole("menuitemradio", { name: "account-review", exact: true }).click();
    await page.getByLabel("Agent 剪辑指令", { exact: true }).fill("整理剪辑方案");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    // Starting the plan explains why this build cannot run it instead of silently
    // falling back to the local model.
    await page.getByRole("alert").filter({ hasText: "ChatGPT 规划需要桌面版登录" }).waitFor();
    expect(await page.getByLabel("Agent 剪辑指令", { exact: true }).inputValue()).toBe("整理剪辑方案");
    expect(await models.innerText()).toBe("account-review");
  });
}, 60_000);

it("edits a daemon-backed sequence, reopens the same version and reconciles a lost save acknowledgement", async () => {
  await withWorkbench(async (page, home, daemon) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const source = path.join(home,"timeline-25.mp4");
    await promisify(execFile)("ffmpeg", ["-v","error","-f","lavfi","-i","testsrc2=s=160x96:r=25","-f","lavfi","-i","sine=frequency=377","-t","4","-c:v","libx264","-c:a","aac",source]);
    await page.locator('input[type="file"]').setInputFiles(source);
    await page.getByText("已导入 timeline-25.mp4",{exact:true}).waitFor();
    await page.getByRole("button",{name:"尚无共享序列",exact:true}).click();
    await page.getByRole("button",{name:"从所选素材建立 · timeline-25.mp4"}).click();
    await page.getByRole("button",{name:"已保存 · v1",exact:true}).waitFor();
    await page.getByRole("button",{name:"自己剪辑",exact:true}).click();
    await page.getByLabel("片段时长（帧）",{exact:true}).fill("45");
    await page.getByLabel("片段时长（帧）",{exact:true}).press("Enter");
    await page.getByRole("button",{name:"已保存 · v2",exact:true}).waitFor();
    await page.getByLabel("新字幕文字").fill("第二句");
    await page.getByRole("button",{name:"添加字幕",exact:true}).click();
    await page.getByRole("button",{name:"已保存 · v3",exact:true}).waitFor();
    await page.getByLabel("输出增益（dB）").fill("-3");
    await page.getByLabel("输出增益（dB）").press("Enter");
    await page.getByRole("button",{name:"已保存 · v4",exact:true}).waitFor();
    const projectId = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!.projectId;
    const doc = daemon.store.projects.editing.state(projectId,daemon.ownerPrincipal()).current!.document;
    expect(doc.draft.audioOperations[0]?.gainMilli).toBe("-3000");
    expect(doc.draft.subtitleOperations[0]?.text).toBe("第二句");
    const request = {requestId:"browser-lost-receipt",projectId,baseVersion:4,action:"edit" as const,changes:[{kind:"protect" as const,clipId:doc.draft.trimOperations[0]!.clipId,mode:"content" as const}]};
    daemon.store.projects.editing.change(request,daemon.ownerPrincipal());
    await page.evaluate(batch=>localStorage.setItem("ave.pendingEdit.v1."+batch.projectId,JSON.stringify(batch)), request);
    await page.reload();
    await page.getByRole("button",{name:"已保存 · v5",exact:true}).waitFor();
    await expect.poll(()=>page.evaluate(key=>localStorage.getItem(key),"ave.pendingEdit.v1."+projectId)).toBeNull();
    expect(await page.getByLabel("保护片段").inputValue()).toBe("content");
    await page.getByRole("button",{name:"审片",exact:true}).click();
    await page.getByRole("button",{name:"历史",exact:true}).click();
    const history=page.getByRole("dialog",{name:"版本历史"});
    await history.getByRole("button",{name:/^v2 · 手动编辑/}).click();
    await history.getByRole("button",{name:"从 v2 恢复为新版本"}).click();
    await page.getByRole("button",{name:"已保存 · v6",exact:true}).waitFor();
    expect(daemon.store.projects.editing.state(projectId,daemon.ownerPrincipal()).current!.document.protectedClips).toHaveLength(0);
    await page.getByRole("button",{name:"自己剪辑",exact:true}).click();
    expect(await page.getByLabel("片段时长（帧）",{exact:true}).inputValue()).toBe("45");
    await page.locator(".ave-studio").focus();
    await page.keyboard.press("Control+z");
    await page.getByRole("button",{name:"已保存 · v7",exact:true}).waitFor();
    expect(await page.getByLabel("保护片段").inputValue()).toBe("content");
    await page.keyboard.press("Control+Shift+z");
    await page.getByRole("button",{name:"已保存 · v8",exact:true}).waitFor();
    expect(await page.getByLabel("保护片段").inputValue()).toBe("none");
    const second = await page.context().newPage();
    try {
      await second.goto(page.url());
      await second.getByRole("button", {name:"已保存 · v8",exact:true}).waitFor();
      // Interrupt just one genuine send before it reaches the server, as a window goes away.
      await page.evaluate(() => {
        const original=WebSocket.prototype.send;
        WebSocket.prototype.send=function(payload) {
          if(typeof payload==="string" && JSON.parse(payload).method==="video.v1.change_editing_sequence") {
            WebSocket.prototype.send=original;
            return;
          }
          return original.call(this,payload);
        };
      });
      await page.getByLabel("片段时长（帧）",{exact:true}).fill("39");
      await page.getByLabel("片段时长（帧）",{exact:true}).press("Enter");
      await page.getByRole("button",{name:"正在保存",exact:true}).waitFor();
      await second.getByLabel("保护片段").selectOption("position");
      await expect.poll(()=>daemon.store.projects.editing.state(projectId,daemon.ownerPrincipal()).current!.version).toBe(9);
      await page.reload();
      await page.getByRole("button",{name:"版本冲突",exact:true}).click();
      const recovery=page.getByRole("dialog",{name:"工程保存状态"});
      await recovery.getByText(/待保存修改基于 v8/).waitFor();
      await recovery.getByRole("button",{name:"重试保存",exact:true}).click();
      await recovery.getByRole("alert").waitFor();
      expect(daemon.store.projects.editing.state(projectId,daemon.ownerPrincipal()).current!.version).toBe(9);
      await recovery.getByRole("button",{name:"保留草稿，返回当前工程"}).click();
      await page.keyboard.press("Escape");
      await page.getByRole("button",{name:"已保存 · v9",exact:true}).click();
      await recovery.getByText("保留的草稿 · v8").waitFor();
    } finally {
      await second.close();
    }

  }, {mediaWorkerTestAdapter:undefined});
},60_000);
