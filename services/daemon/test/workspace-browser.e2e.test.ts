import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright-core";
import { AveClient } from "@ave/client-sdk";
import { WebSocket as NodeWebSocket } from "ws";
import { expect, it } from "vitest";
import { AveDaemon } from "../src/index.js";
import { clipDraft, sha256Buf } from "./e2e/harness.js";

// Hold a single real request at the socket so assertions can inspect the state before
// the daemon sees it. The rejection case sends a stale revision through the normal RPC.
async function holdPlanningSubmission(page: Page) {
  await page.evaluate(() => {
    const send = window.WebSocket.prototype.send;
    window.WebSocket.prototype.send = function (data) {
      const frame = typeof data === "string" ? JSON.parse(data) : null;
      if (frame?.method !== "video.v1.start_planning_run") return send.call(this, data);
      window.WebSocket.prototype.send = send;
      (window as unknown as { releaseSubmission: (stale: boolean) => void }).releaseSubmission = stale => {
        if (stale) frame.input.objectEditScope.expectedRevision = "0";
        send.call(this, JSON.stringify(frame));
      };
    };
  });
}
async function releasePlanningSubmission(page: Page, stale = false) {
  await page.evaluate(stale => (window as unknown as { releaseSubmission: (stale: boolean) => void }).releaseSubmission(stale), stale);
}

it("creates an automatic workspace with separate persistent chats, GFM messages, tool steps and file links opening real video", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-workspace-browser-"));
  const seen: Array<{ messages: Array<{ role: string; name?: string; content: string }> }> = [];
  let daemon: AveDaemon | undefined;
  let requestedFrames = 0;
  const rich = "## 格式测试答复\n\n**粗体**和 `代码`。\n\n- 第一项\n- 第二项\n\n| 项目 | 值 |\n| --- | --- |\n| 时长 | 2 秒 |\n\n> 引用说明\n\n```json\n{\"duration\":2}\n```\n\n<script>window.injected=true</script>\n\n[危险链接](javascript:alert(1))";
  const provider = http.createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); seen.push(body);
      const current = body.messages.map((message: { content?: string }) => message.content ?? "").join("\n");
      let message: unknown;
      const first = body.messages.find((m: { role: string }) => m.role === "user")?.content;
      const requestText = Array.isArray(first) ? first.find(part => part.type === "text")?.text : undefined;
      if (requestText?.endsWith("User edit request:\n帧回执验收")) {
        if (!first.some((part: { image_url?: { url: string } }) => part.image_url?.url.startsWith("data:image/jpeg;base64,")))
          throw new Error("First provider turn did not carry the requested image");
        const manifest = requestText.split("User-requested source frame manifest:\n")[1].split("\n\n")[0];
        requestedFrames = JSON.parse(manifest).frames.length;
        message = { role: "assistant", content: "已收到选区预览。", tool_calls: [] };
      } else if (current.includes("保留前2秒")) {
        const project = daemon!.store.projects.listProjects(daemon!.ownerPrincipal())[0]!;
        const snapshot = daemon!.store.projects.getProjectSnapshot(project.projectId, daemon!.ownerPrincipal());
        const asset = snapshot.assets[0]!;
        const args = { assetId: asset.assetId, contentHash: asset.original.sha256 };
        const call = (id: string, name: string, input: unknown) => ({
          id, type: "function", function: { name, arguments: JSON.stringify(input) },
        });
        if (body.messages.some((m: { tool_call_id?: string }) => m.tool_call_id === "frames")) {
          const parts = body.messages.at(-1)?.content;
          if (!Array.isArray(parts) || !parts.some(part => part.image_url?.url?.startsWith("data:image/jpeg;base64,")))
            throw new Error("Provider did not receive the observation image");
          message = { role: "assistant", content: "素材已检查，正在提交前两秒的剪辑。", tool_calls: [
            call("submit", "submit_edit_plan", clipDraft(snapshot, asset, { tag: "workspace-browser", intent: "保留前2秒" })),
          ] };
        } else {
          message = { role: "assistant", content: "我会先检查素材信息，再裁剪视频。", tool_calls: [
            call("inspect", "get_asset_metadata", args),
            call("streams", "get_contact_sheet", args),
            call("frames", "get_contact_sheet", { ...args, observation: {
              mode: "overview", streamUid: asset.streams.find(s => s.kind === "video")!.streamUid, maxFrames: 2,
            } }),
          ] };
        }
      } else message = { role: "assistant", content: rich, tool_calls: [] };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {res.writeHead(500).end(String(error));}
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    daemon = await AveDaemon.create({ aveHome: home, planner: { baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`, model: "workspace-protocol-fixture" } });
    const address = await daemon.start();
    const browser = await chromium.launch({ executablePath: process.env.AVE_TEST_CHROMIUM ?? [chromium.executablePath(), "/usr/lib/chromium/chromium", "/opt/google/chrome/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync) });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(() => {
        (window as unknown as { projectReads: number }).projectReads = 0;
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (typeof data === "string") try {
            const request = JSON.parse(data);
            if (request.kind === "request" && ["video.v1.get_project", "video.v1.list_object_edits"].includes(request.method)) (window as unknown as { projectReads: number }).projectReads += 1;
          } catch {}
          return send.call(this, data);
        };
      });
      const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
      url.searchParams.set("wsUrl", address.wsUrl); url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      await page.getByLabel("后台已连接", { exact: true }).waitFor();
      await page.getByRole("textbox", { name: "项目名称", exact: true }).fill("项目多聊验收");
      await page.getByRole("button", { name: "新建项目", exact: true }).click();
      await page.locator(".ave-project-title").getByText("项目多聊验收", { exact: true }).waitFor();
      expect(await page.locator(".ave-chat-item[aria-current=page]").innerText()).toBe("新聊天");
      expect(await page.locator(".ave-topbar-right").getByRole("button",{name:"导出",exact:true}).isVisible()).toBe(true);
      const appNav = page.getByRole("navigation", { name: "应用导航", exact: true });
      const projectRail = page.getByLabel("项目与素材栏", { exact: true });
      expect(await appNav.getByRole("button", { name: "登录与模型授权", exact: true }).count()).toBe(1);
      expect(await projectRail.getByRole("button", { name: "登录与模型授权", exact: true }).count()).toBe(0);
      const navRect = await appNav.boundingBox(); const railRect = await projectRail.boundingBox();
      expect(navRect!.x + navRect!.width).toBeLessThanOrEqual(railRect!.x + 1);
      const initialComposer = page.getByLabel("Agent 剪辑指令", { exact: true });
      await initialComposer.fill("导航切换保留草稿");
      await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
      expect(await projectRail.isVisible()).toBe(false);
      expect(await appNav.isVisible()).toBe(true);
      expect(await page.getByLabel("当前聊天", {exact: true}).innerText()).toBe("新聊天");
      await appNav.getByRole("button", { name: "主页", exact: true }).click();
      expect(await projectRail.isVisible()).toBe(true);
      expect(await initialComposer.inputValue()).toBe("导航切换保留草稿");
      await appNav.getByRole("button", { name: "主页", exact: true }).press("Tab");
      expect(await page.locator(".ave-studio").getAttribute("data-workspace")).toBe("ai");
      await appNav.getByRole("button", { name: "搜索与命令", exact: true }).click();
      await page.getByRole("dialog", { name: "命令面板", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      expect(await appNav.getByRole("button", { name: "搜索与命令", exact: true }).evaluate(button => button === document.activeElement)).toBe(true);
      await initialComposer.fill("");

      expect(await page.getByRole("button", { name: /^审批/ }).count()).toBe(0);
      expect(await page.getByText("素材库", { exact: true }).count()).toBe(0);
      expect(await page.getByLabel("素材箱视图").count()).toBe(0);
      expect(await page.getByRole("button", { name: "分析切点", exact: true }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "分析波形", exact: true }).count()).toBe(0);
      const projectOptions = page.getByRole("button", { name: "项目多聊验收：项目选项", exact: true });
      await projectOptions.click();
      const projectMenu = page.getByRole("dialog", { name: "项目多聊验收：项目选项", exact: true });
      await projectMenu.getByRole("button", { name: "1 次聊天", exact: true }).waitFor();
      await projectMenu.getByRole("button", { name: "置顶项目 项目多聊验收", exact: true }).click();
      await projectMenu.getByRole("button", { name: "编辑项目", exact: true }).click();
      const editProject = page.getByRole("dialog", { name: "编辑项目", exact: true });
      await editProject.getByLabel("编辑项目名称").fill("项目菜单验收");
      await editProject.getByRole("button", { name: "保存", exact: true }).click();
      await page.locator(".ave-project-title").getByText("项目菜单验收", { exact: true }).waitFor();
      await page.getByRole("button", { name: "项目菜单验收：项目选项", exact: true }).click();
      await page.getByRole("button", { name: "编辑项目", exact: true }).click();
      await editProject.getByLabel("编辑项目名称").fill("项目多聊验收");
      await editProject.getByRole("button", { name: "保存", exact: true }).click();
      await page.locator(".ave-project-title").getByText("项目多聊验收", { exact: true }).waitFor();
      const project = daemon.store.projects.listProjects(daemon.ownerPrincipal())[0]!;
      expect(daemon.store.projects.workspace(project.projectId)?.automaticExecution).toBe(true);
      const source = path.join(home, "source.mp4");
      await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25", "-t", "3", "-c:v", "libx264", source]);
      await page.locator('input[type="file"]').setInputFiles(source);
      await page.getByText("已导入 source.mp4", { exact: true }).waitFor();
      await page.getByRole("button", { name: "关闭文件预览", exact: true }).click();
      expect(await page.locator(".ave-center").isVisible()).toBe(false);
      await page.locator(".ave-project-files").getByRole("button", { name: /^source\.mp4/ }).click();
      await page.getByLabel("素材预览", { exact: true }).waitFor();
      expect(await page.locator(".ave-center").isVisible()).toBe(true);
      await page.getByRole("button", { name: "关闭文件预览", exact: true }).click();
      await appNav.getByRole("button", { name: "搜索与命令", exact: true }).click();
      const assetQuery = page.getByRole("textbox", { name: "搜索项目、聊天、素材或命令", exact: true });
      await assetQuery.fill("source.mp4");
      await assetQuery.press("Enter");
      await page.getByLabel("素材预览", { exact: true }).waitFor();
      await page.getByRole("button", { name: "登录与模型授权", exact: true }).click();
      const modelDialog = page.getByRole("dialog", { name: "模型与授权", exact: true });
      await modelDialog.getByLabel("模型服务类型").fill("local");
      await modelDialog.getByLabel("规划模型名称").fill("workspace-protocol-fixture");
      await modelDialog.getByRole("button", { name: "登记模型配置", exact: true }).click();
      await expect.poll(() => page.locator(".ave-model-picker").textContent()).toContain("workspace-protocol-fixture");
      await page.keyboard.press("Escape");
      expect(await page.getByRole("button", { name: "登录与模型授权", exact: true }).evaluate(button => document.activeElement === button)).toBe(true);
      expect(await page.locator(".ave-composer").getByRole("button").count()).toBe(2);
      expect(await page.locator(".ave-composer").locator("select,.ave-badge,.ave-warning,.ave-composer-target").count()).toBe(0);
      expect(await page.locator(".ave-project-chats").innerText()).not.toMatch(/\/Users\/|\/private\/|新建聊天/);
      const modelTrigger = page.getByRole("button", { name: "选择模型", exact: true });
      await modelTrigger.click();
      await page.getByRole("menuitemradio", { name: "workspace-protocol-fixture", exact: true }).click();
      await modelTrigger.click();
      expect(await page.getByRole("menuitemradio", { name: "workspace-protocol-fixture", exact: true }).getAttribute("aria-checked")).toBe("true");
      await page.keyboard.press("Escape");
      expect(await modelTrigger.evaluate(button => document.activeElement === button)).toBe(true);
      const composer = page.getByLabel("Agent 剪辑指令", { exact: true });
      await holdPlanningSubmission(page);
      await composer.fill("格式与上下文测试甲"); await page.getByRole("button", { name: "发送", exact: true }).click();
      const pending = page.locator('[data-submission-state="sending"]');
      await pending.getByText("格式与上下文测试甲", { exact: true }).waitFor();
      expect(await composer.inputValue()).toBe("");
      await composer.fill("回执到达前写的下一句");
      await releasePlanningSubmission(page);
      await page.getByRole("heading", { name: "格式测试答复", exact: true }).waitFor();
      expect(await composer.inputValue()).toBe("回执到达前写的下一句");
      expect(await page.locator(".ave-agent-stream").getByText("格式与上下文测试甲", { exact: true }).count()).toBe(1);
      expect(await pending.count()).toBe(0);
      await composer.fill("/看");
      await page.getByRole("option", { name: /\/看画面 当前选区发生了什么？/ }).click();
      expect(await composer.inputValue()).toBe("/看画面 当前选区发生了什么？");
      await composer.fill("/help");
      await composer.press("Control+Enter");
      const help = page.locator(".ave-agent-stream").getByText("/help", { exact: true });
      await help.waitFor();
      await page.locator(".ave-agent-stream").getByText(/\/看画面 当前选区发生了什么？/).waitFor();
      expect(await help.evaluate(el => Boolean(document.querySelector(".ave-request")!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
      expect(await page.locator(".ave-chat-markdown table").count()).toBe(1);
      expect(await page.locator(".ave-chat-markdown pre code").innerText()).toContain('"duration":2');
      expect(await page.evaluate(() => Boolean((window as unknown as { injected?: boolean }).injected))).toBe(false);
      expect(await page.getByRole("link", { name: "危险链接", exact: true }).getAttribute("href")).not.toMatch(/^javascript:/i);
      await composer.fill("第一段聊天未发送的草稿");
      await page.getByRole("button", { name: "项目多聊验收：新建聊天", exact: true }).click();
      await expect.poll(() => composer.inputValue()).toBe("");
      await composer.fill("格式与上下文测试乙"); await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("heading", { name: "格式测试答复", exact: true }).waitFor();
      expect(JSON.stringify(seen[1])).not.toContain("格式与上下文测试甲");
      const longPrompt = Array.from({ length: 18 }, (_, index) => `第 ${index + 1} 个镜头保持原速。`).join("\n");
      const compactHeight = await composer.evaluate(el => el.clientHeight);
      await composer.fill(longPrompt);
      expect(await composer.evaluate(el => el.clientHeight)).toBeGreaterThan(compactHeight);
      await holdPlanningSubmission(page);
      await composer.press("Control+Enter");
      const expand = pending.getByRole("button", { name: "展开完整指令" });
      await expand.click();
      expect(await pending.getByRole("button", { name: "收起指令" }).getAttribute("aria-expanded")).toBe("true");
      await composer.fill("乙的新草稿");
      await page.getByRole("button", { name: "格式与上下文测试甲", exact: true }).click();
      await releasePlanningSubmission(page, true);
      await page.getByRole("button", { name: "格式与上下文测试乙", exact: true }).click();
      await page.locator('[data-submission-state="failed"]').getByText(/未能提交/).waitFor();
      expect(await composer.inputValue()).toBe("乙的新草稿");
      await holdPlanningSubmission(page);
      await composer.fill(longPrompt);
      await composer.press("Control+Enter");
      await pending.waitFor();
      await releasePlanningSubmission(page, true);
      await expect.poll(() => composer.inputValue()).toBe(longPrompt);
      expect(await page.locator('[data-submission-state="failed"]').count()).toBe(1);
      expect(seen).toHaveLength(2);
      await page.waitForTimeout(100);
      await page.evaluate(() => { (window as unknown as { projectReads: number }).projectReads = 0; });
      await page.getByRole("button", { name: "格式与上下文测试甲", exact: true }).click();
      expect(await composer.inputValue()).toBe("第一段聊天未发送的草稿");
      await page.waitForTimeout(60);
      expect(await page.evaluate(() => (window as unknown as { projectReads: number }).projectReads)).toBe(0);
      await composer.fill("/看画面 帧回执验收");
      await composer.press("Control+Enter");
      await page.getByText("已收到选区预览。", { exact: true }).waitFor();
      expect(requestedFrames).toBeGreaterThan(0);
      const requestedActivity = page.locator(".ave-request").last().locator(".ave-run-activity");
      await requestedActivity.locator("summary").click();
      await requestedActivity.getByText(`已向模型发送 ${requestedFrames} 帧`, { exact: true }).waitFor();

      await composer.fill("保留前2秒"); await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("button",{name:"已保存 · v1",exact:true}).waitFor();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="当前工程 v1视频"]')?.readyState ?? 0) >= 2);
      expect(daemon.store.projects.getProjectSnapshot(project.projectId,daemon.ownerPrincipal()).jobs.some(job=>job.kind==="export")).toBe(false);
      const activity = page.locator(".ave-request").last().locator(".ave-run-activity");
      await activity.locator("summary").click();
      await activity.getByText("检查素材信息", { exact: true }).waitFor();
      await activity.getByText("提交视频编辑", { exact: true }).waitFor();
      const previews = activity.locator("li").filter({ hasText: "查询素材预览" });
      expect(await previews.count()).toBe(2);
      expect(await previews.first().innerText()).not.toContain("已向模型发送");
      await previews.last().getByText("已向模型发送 2 帧", { exact: true }).waitFor();
      await mkdir(".tools/acceptance/frame-preview", { recursive: true });
      await activity.screenshot({ path: ".tools/acceptance/frame-preview/activity.png", animations: "disabled" });
      // Keep the legacy explicit trim-and-deliver command and its file/reader regression alongside editable initial drafts.
      await composer.fill("/trim 0 2 交付前两秒");
      await page.getByRole("button", {name:"发送",exact:true}).click();
      const output = page.locator(".ave-chat-file-link").filter({ hasText: /^AVE-/ }).first();
      await output.waitFor({ timeout: 30000 });
      await expect.poll(() => page.locator(".ave-chat-item[aria-current=page] .ave-chat-activity").count()).toBe(0);
      const snapshot = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
      const exported = snapshot.jobs.find(job => job.savedFile)!;
      expect(sha256Buf(await readFile(path.join(snapshot.workspace!.directory!, exported.savedFile!.relativePath)))).toBe(exported.savedFile!.sha256);
      await output.click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      expect(await page.locator(".ave-preview-file-header").innerText()).toContain(exported.savedFile!.name);
      expect(await page.locator(".ave-agent-stream .approval,.ave-agent-stream .job,.ave-agent-dock > .ave-pane-header").count()).toBe(0);
      await page.reload(); await output.waitFor();
      expect(await page.locator(".ave-chat-item").count()).toBe(2);
      await output.click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      // Creating a chat from another project's row must switch to that project,
      // while cached chats remain independently selectable in the sidebar.
      await page.locator(".ave-project-create > summary").click();
      await page.getByRole("textbox", { name: "项目名称", exact: true }).fill("另一个项目");
      await page.getByRole("button", { name: "新建项目", exact: true }).click();
      await page.locator(".ave-project-title").getByText("另一个项目", { exact: true }).waitFor();
      await page.locator(".ave-project-item").filter({ hasText: "项目多聊验收" }).click();
      await page.locator(".ave-project-title").getByText("项目多聊验收", { exact: true }).waitFor();
      await page.getByRole("button", { name: "另一个项目：新建聊天", exact: true }).click();
      await page.locator(".ave-project-title").getByText("另一个项目", { exact: true }).waitFor();
      const otherProject = daemon.store.projects.listProjects(daemon.ownerPrincipal()).find(item => item.title === "另一个项目")!;
      await expect.poll(() => daemon.store.projects.listConversations(otherProject.projectId, daemon.ownerPrincipal()).length).toBe(2);
      expect(daemon.store.projects.listConversations(project.projectId, daemon.ownerPrincipal()).length).toBe(2);
      await page.getByRole("button", { name: "格式与上下文测试甲", exact: true }).click();
      await page.locator(".ave-project-title").getByText("项目多聊验收", { exact: true }).waitFor();
      await output.click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      await mkdir(".tools/workspace-ui", { recursive: true });
      for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [800, 700]]) {
        await page.setViewportSize({ width, height });
        if (width === 800 && await page.getByLabel("项目与素材栏", { exact: true }).isVisible()) await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
        expect(await appNav.isVisible()).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight)).toBe(true);
        await page.screenshot({ path: `.tools/workspace-ui/automatic-${width}x${height}.png`, animations: "disabled" });
        if (width === 1440) {
          await modelTrigger.click();
          await page.screenshot({ path: ".tools/workspace-ui/model-menu.png", animations: "disabled" });
          await page.keyboard.press("Escape");
          await projectOptions.click();
          await page.screenshot({ path: ".tools/workspace-ui/project-menu.png", animations: "disabled" });
          await page.keyboard.press("Escape");
        }
      }
      expect(errors).toEqual([]);
      const startEdit = seen.find(body => JSON.stringify(body).includes("保留前2秒"));
      expect(JSON.stringify(startEdit)).toContain("格式与上下文测试甲");
      expect(JSON.stringify(startEdit)).not.toContain("格式与上下文测试乙");

      // Hold the first real export read until the second file is already playing.
      await page.setViewportSize({ width: 1440, height: 900 });
      await composer.fill("/trim 0 1 预览切换验收");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      const fileLinks = page.locator(".ave-chat-file-link").filter({ hasText: /^AVE-/ });
      await expect.poll(() => fileLinks.count(), { timeout: 30000 }).toBe(2);
      expect(await page.locator(".ave-agent-stream .ave-user-prompt").filter({ hasText: "预览切换验收" }).count()).toBe(1);
      expect(await page.locator(".ave-agent-stream .assistant").filter({ hasText: "正在剪辑：预览切换验收" }).count()).toBe(0);
      const secondName = (await fileLinks.last().locator("span").first().innerText()).trim();
      const artifactId = exported.artifacts.find(artifact => artifact.kind === "export")!.artifactId;
      type PreviewGate = Window & { releaseExportRead?: () => Promise<void> };
      await page.evaluate((id) => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (typeof data === "string") {
            const request = JSON.parse(data);
            if (request.method === "video.v1.read_asset_chunk" && request.input.assetId === id) {
              WebSocket.prototype.send = send;
              (window as PreviewGate).releaseExportRead = () => new Promise<void>(resolve => {
                const onMessage = (event: MessageEvent) => {
                  if (typeof event.data !== "string" || JSON.parse(event.data).id !== request.id) return;
                  this.removeEventListener("message", onMessage);
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
                };
                this.addEventListener("message", onMessage);
                send.call(this, data);
              });
              return;
            }
          }
          send.call(this, data);
        };
      }, artifactId);
      await fileLinks.first().click();
      await page.getByRole("status").filter({ hasText: `正在读取并校验 ${exported.savedFile!.name}` }).waitFor();
      await page.waitForFunction(() => Boolean((window as PreviewGate).releaseExportRead));
      await fileLinks.last().click();
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('video[aria-label="成片预览"]')?.readyState ?? 0) >= 2);
      await page.evaluate(() => (window as PreviewGate).releaseExportRead!());
      expect(await page.locator(".ave-preview-file-header").innerText()).toContain(secondName);
    } finally { await browser.close(); }
  } finally {
    await daemon?.stop();
    provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 90000);

it("finds an unvisited chat past the first result page and preserves the search through daemon updates", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-chat-search-"));
  const daemon = await AveDaemon.create({ aveHome: home });
  const address = await daemon.start();
  const client = new AveClient({
    url: address.wsUrl, auth: { kind: "localOwner", token: address.ownerToken },
    WebSocketImpl: NodeWebSocket as unknown as new (url: string) => never, reconnect: false,
  });
  try {
    await client.connect();
    const base = await client.createProject({requestId: "base", title: "主项目", automaticExecution: true});
    const browser = await chromium.launch({ executablePath: process.env.AVE_TEST_CHROMIUM ?? [chromium.executablePath(), "/usr/lib/chromium/chromium", "/opt/google/chrome/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync) });
    try {
      const page = await browser.newPage({viewport: {width: 800, height: 700}});
      const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
      url.searchParams.set("wsUrl", address.wsUrl);
      url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      await page.locator(".ave-project-title strong").getByText("主项目", {exact: true}).waitFor();
      const target = await client.createProject({requestId: "unvisited", title: "未访问项目"});
      for (let i = 0; i < 65; i++) {
        await client.call("video.v1.create_conversation", {
          requestId: `chat-${i}`, projectId: target.projectId, title: `素材讨论 ${String(i).padStart(2, "0")}`,
        });
      }
      const search = page.getByRole("button", {name: "搜索与命令", exact: true});
      await search.click();
      const dialog = page.getByRole("dialog", {name: "命令面板"});
      const input = dialog.getByRole("textbox");
      await input.fill("素材讨论");
      await dialog.getByRole("option").first().waitFor();
      expect(await dialog.getByRole("option").count()).toBeLessThanOrEqual(60);
      await input.fill("素材讨论 6");
      await input.press("ArrowDown");
      const before = await dialog.getByRole("option", {selected: true}).innerText();
      await client.call("video.v1.rename_project", {requestId: "rename", projectId: base.projectId, expectedRevision: base.revision, expectedTitle: base.title, title: "主项目已改名"});
      await page.locator(".ave-project-title strong").getByText("主项目已改名", {exact: true}).waitFor();
      expect(await input.inputValue()).toBe("素材讨论 6");
      expect(await dialog.getByRole("option", {selected: true}).innerText()).toBe(before);
      await input.fill("素材讨论 64");
      await input.press("Enter");
      await expect.poll(() => page.getByLabel("当前聊天", {exact: true}).innerText()).toBe("素材讨论 64");
      expect(await page.locator(".ave-project-title strong").innerText()).toBe("未访问项目");
      expect(await page.locator(".ave-project-item").filter({hasText: "主项目已改名"}).getAttribute("title")).toContain("上次同步");
      await search.click();
      await expect.poll(() => dialog.getByRole("option").first().innerText()).toContain("素材讨论 64");
    } finally { await browser.close(); }
  } finally {
    client.close();
    await daemon.stop();
    await rm(home, {recursive: true, force: true});
  }
}, 30_000);

it("grants and revokes preview frames per project, model and destination in the model dialog", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-frame-permission-"));
  const daemon = await AveDaemon.create({ aveHome: home });
  const address = await daemon.start();
  try {
    const owner = daemon.ownerPrincipal();
    const { projectId } = daemon.store.projects.createProject({ requestId: "project", title: "预览帧授权", principal: owner });
    const policy = daemon.store.plans.setModelPolicy({ projectId, requestId: "model", policy: {
      provider: "custom", modelId: "vision", enabled: true, location: "cloud", stages: ["planning", "qa"],
      note: "studio", maxFrames: "8",
    } }, owner);
    daemon.store.plans.setModelPolicy({ projectId, requestId: "chatgpt", policy: {
      provider: "chatgpt", modelId: "vision", enabled: true, location: "cloud", stages: ["planning"],
    } }, owner);
    const browser = await chromium.launch({ executablePath: process.env.AVE_TEST_CHROMIUM ?? [
      chromium.executablePath(), "/usr/lib/chromium/chromium", "/opt/google/chrome/chrome",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].find(existsSync) });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
      url.searchParams.set("wsUrl", address.wsUrl);
      url.searchParams.set("token", address.ownerToken);
      await page.goto(url.href);
      await page.locator(".ave-project-title strong").getByText("预览帧授权", { exact: true }).waitFor();
      const open = page.getByRole("button", { name: "登录与模型授权", exact: true });
      const rail = page.getByLabel("项目与素材栏", { exact: true });
      await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
      expect(await rail.isVisible()).toBe(false);
      await open.click();
      const dialog = page.getByRole("dialog", { name: "模型与授权", exact: true });
      const custom = dialog.locator(".ave-model-policy").filter({ hasText: "custom/vision" });
      const fixed = dialog.locator(".ave-model-policy").filter({ hasText: "chatgpt/vision" });
      await custom.locator("summary").press("Enter");
      const grant = custom.getByRole("button", { name: "允许发送预览帧" });
      expect(await grant.isDisabled()).toBe(true);
      await dialog.getByRole("button", { name: "允许项目使用云模型" }).click();
      await custom.getByLabel("接收地址").fill("https://model.example/v1");
      await grant.click();
      await custom.getByRole("alert").waitFor();
      await custom.getByLabel("接收地址").fill("https://model.example/");
      await grant.press("Enter");
      await custom.getByText("https://model.example", { exact: true }).waitFor();
      const current = () => daemon.store.plans.listModelPolicies(projectId, owner).find(p => p.provider === "custom");
      expect(current()).toEqual({ ...policy, framePreviewDestination: "https://model.example" });
      await fixed.locator("summary").press("Enter");
      expect(await fixed.getByText("https://api.openai.com", { exact: true }).isVisible()).toBe(true);
      expect(await fixed.getByRole("textbox").count()).toBe(0);

      await mkdir(".tools/acceptance/frame-preview", { recursive: true });
      for (const [width, height] of [[1280,800], [1440,900], [1920,1080], [800,700]]) {
        await page.setViewportSize({ width, height });
        await custom.getByRole("button", { name: "撤销预览帧授权" }).scrollIntoViewIfNeeded();
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: `.tools/acceptance/frame-preview/models-${width}.png`, animations: "disabled" });
      }
      await page.keyboard.press("Escape");
      expect(await open.evaluate(button => document.activeElement === button)).toBe(true);
      await page.reload();
      await open.click();
      await custom.getByText("视频预览帧 · 已授权").click();
      await custom.getByRole("button", { name: "撤销预览帧授权" }).press("Enter");
      await custom.getByText("视频预览帧 · 未授权").waitFor();
      expect(current()).toEqual(policy);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  } finally {
    await daemon.stop();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
