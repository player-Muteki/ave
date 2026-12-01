import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { AveDaemon } from "../src/index.js";
import { clipDraft, sha256Buf } from "./e2e/harness.js";

it("creates an automatic workspace with separate persistent chats, GFM messages, tool steps and file links opening real video", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-workspace-browser-"));
  const seen: Array<{ messages: Array<{ role: string; name?: string; content: string }> }> = [];
  let daemon: AveDaemon | undefined;
  const rich = "## 格式测试答复\n\n**粗体**和 `代码`。\n\n- 第一项\n- 第二项\n\n| 项目 | 值 |\n| --- | --- |\n| 时长 | 2 秒 |\n\n> 引用说明\n\n```json\n{\"duration\":2}\n```\n\n<script>window.injected=true</script>\n\n[危险链接](javascript:alert(1))";
  const provider = http.createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); seen.push(body);
      const current = body.messages.map((message: { content?: string }) => message.content ?? "").join("\n");
      let message: unknown;
      if (current.includes("保留前2秒")) {
        const project = daemon!.store.projects.listProjects(daemon!.ownerPrincipal())[0]!;
        const snapshot = daemon!.store.projects.getProjectSnapshot(project.projectId, daemon!.ownerPrincipal());
        const asset = snapshot.assets[0]!;
        const last = body.messages.at(-1);
        message = last?.role === "tool" && last.name === "get_asset_metadata"
          ? { role: "assistant", content: "素材已检查，正在提交前两秒的剪辑。", tool_calls: [{ id: "submit", type: "function", function: { name: "submit_edit_plan", arguments: JSON.stringify(clipDraft(snapshot, asset, { tag: "workspace-browser", intent: "保留前2秒" })) } }] }
          : { role: "assistant", content: "我会先检查素材信息，再裁剪视频。", tool_calls: [{ id: "inspect", type: "function", function: { name: "get_asset_metadata", arguments: JSON.stringify({ assetId: asset.assetId, contentHash: asset.original.sha256 }) } }] };
      } else message = { role: "assistant", content: rich, tool_calls: [] };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {res.writeHead(500).end(String(error));}
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    daemon = await AveDaemon.create({ aveHome: home, planner: { baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`, model: "workspace-protocol-fixture" } });
    const address = await daemon.start();
    const browser = await chromium.launch({ executablePath: process.env.AVE_TEST_CHROMIUM ?? [chromium.executablePath(), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync) });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
      url.searchParams.set("wsUrl", address.wsUrl); url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      await page.getByLabel("后台已连接", { exact: true }).waitFor();
      await page.getByRole("textbox", { name: "项目名称", exact: true }).fill("项目多聊验收");
      await page.getByRole("button", { name: "新建项目", exact: true }).click();
      await page.locator(".ave-project-title").getByText("项目多聊验收", { exact: true }).waitFor();
      expect(await page.locator(".ave-topbar-right").isVisible()).toBe(false);
      expect(await page.getByRole("button", { name: /^审批/ }).count()).toBe(0);
      const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
      expect(daemon.store.projects.workspace(project.projectId)?.automaticExecution).toBe(true);
      const source = path.join(home, "source.mp4");
      await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25", "-t", "3", "-c:v", "libx264", source]);
      await page.locator('input[type="file"]').setInputFiles(source);
      await page.getByText("已导入 source.mp4", { exact: true }).waitFor();
      await page.getByRole("button", { name: "关闭文件预览", exact: true }).click();
      expect(await page.locator(".ave-center").isVisible()).toBe(false);
      await page.getByRole("button", { name: /^source\.mp4/ }).click();
      await page.getByLabel("素材预览", { exact: true }).waitFor();
      expect(await page.locator(".ave-center").isVisible()).toBe(true);
      await page.getByRole("button", { name: "模型与授权", exact: true }).click();
      const modelDialog = page.getByRole("dialog", { name: "模型与授权", exact: true });
      await modelDialog.getByLabel("模型服务类型").fill("local");
      await modelDialog.getByLabel("规划模型名称").fill("workspace-protocol-fixture");
      await modelDialog.getByRole("button", { name: "登记模型配置", exact: true }).click();
      await page.getByLabel("当前规划模型").locator('option', { hasText: "workspace-protocol-fixture" }).waitFor({ state: "attached" });
      await page.keyboard.press("Escape");
      const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
      await composer.fill("格式与上下文测试甲"); await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("heading", { name: "格式测试答复", exact: true }).waitFor();
      expect(await page.locator(".ave-chat-markdown table").count()).toBe(1);
      expect(await page.locator(".ave-chat-markdown pre code").innerText()).toContain('"duration":2');
      expect(await page.evaluate(() => Boolean((window as unknown as { injected?: boolean }).injected))).toBe(false);
      expect(await page.getByRole("link", { name: "危险链接", exact: true }).getAttribute("href")).not.toMatch(/^javascript:/i);
      await composer.fill("第一段聊天未发送的草稿");
      await page.getByRole("button", { name: "新聊天", exact: true }).click();
      await expect.poll(() => composer.inputValue()).toBe("");
      await composer.fill("格式与上下文测试乙"); await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("heading", { name: "格式测试答复", exact: true }).waitFor();
      expect(JSON.stringify(seen[1])).not.toContain("格式与上下文测试甲");
      await page.getByRole("button", { name: "格式与上下文测试甲", exact: true }).click();
      expect(await composer.inputValue()).toBe("第一段聊天未发送的草稿");
      await composer.fill("保留前2秒"); await page.getByRole("button", { name: "发送", exact: true }).click();
      const output = page.locator(".ave-chat-file-link").filter({ hasText: /^AVE-/ }).first();
      await output.waitFor({ timeout: 30000 });
      const snapshot = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
      const exported = snapshot.jobs.find(job => job.savedFile)!;
      expect(sha256Buf(await readFile(path.join(snapshot.workspace!.directory!, exported.savedFile!.relativePath)))).toBe(exported.savedFile!.sha256);
      const activity = page.locator(".ave-request").last().locator(".ave-run-activity");
      await activity.locator("summary").click();
      await activity.getByText("检查素材信息", { exact: true }).waitFor();
      await activity.getByText("提交视频编辑", { exact: true }).waitFor();
      await output.click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      expect(await page.locator(".ave-preview-file-header").innerText()).toContain(exported.savedFile!.name);
      expect(await page.locator(".ave-agent-stream .approval,.ave-agent-stream .job,.ave-agent-dock > .ave-pane-header").count()).toBe(0);
      await page.reload(); await output.waitFor();
      expect(await page.locator(".ave-chat-item").count()).toBe(2);
      await output.click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      await mkdir(".tools/workspace-ui", { recursive: true });
      for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [800, 700]]) {
        await page.setViewportSize({ width, height });
        if (width === 800 && await page.getByLabel("项目与素材栏", { exact: true }).isVisible()) await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight)).toBe(true);
        await page.screenshot({ path: `.tools/workspace-ui/automatic-${width}x${height}.png`, animations: "disabled" });
      }
      expect(errors).toEqual([]);
      const startEdit = seen.find(body => JSON.stringify(body).includes("保留前2秒"));
      expect(JSON.stringify(startEdit)).toContain("格式与上下文测试甲");
      expect(JSON.stringify(startEdit)).not.toContain("格式与上下文测试乙");
    } finally { await browser.close(); }
  } finally {
    await daemon?.stop();
    provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 90000);
