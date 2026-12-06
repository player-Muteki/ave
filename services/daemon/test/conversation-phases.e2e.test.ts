import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";
import { AveDaemon } from "../src/index.js";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it("shows each real planner commentary turn before its final answer, including after reloading or changing chats", async () => {
  const home = await mkdtemp(
    path.join(os.tmpdir(), "ave-conversation-phases-"),
  );
  const stages = [
    "我先核对本项目的素材清单。",
    "素材清单已核对，我再查看对象编辑记录。",
  ];
  const final = "核对完成，项目里没有对象编辑记录。";
  const prompt = "请核对素材和对象编辑记录";
  const model = "phases-protocol-fixture";
  const turns = [gate(), gate(), gate()];
  const lastTools: (string | undefined)[] = [];
  let projectId: string;
  // Each gate releases one genuine provider response. The daemon worker must
  // execute the previous tool to reach the next gate; no UI events are injected.
  const provider = http.createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const turn = lastTools.length;
      lastTools.push(body.messages.at(-1)?.name);
      if (!turns[turn]) throw new Error(`unexpected provider turn ${turn}`);
      await turns[turn].wait;
      const tool = ["get_project_snapshot", "get_object_edits"][turn];
      const message = tool
        ? {
            role: "assistant",
            content: stages[turn],
            tool_calls: [
              {
                id: `check-${turn}`,
                type: "function",
                function: {
                  name: tool,
                  arguments: JSON.stringify({ projectId }),
                },
              },
            ],
          }
        : { role: "assistant", content: final };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  let daemon: AveDaemon | undefined;
  let browser: Browser | undefined;
  try {
    const port = (provider.address() as { port: number }).port;
    daemon = await AveDaemon.create({
      aveHome: home,
      planner: { model, baseUrl: `http://127.0.0.1:${port}/v1` },
    });
    const principal = daemon.ownerPrincipal();
    const project = daemon.store.projects.createProject({
      principal,
      requestId: "phase-project",
      title: "逐步核对",
      automaticExecution: true,
    });
    projectId = project.projectId;
    daemon.store.projects.createConversation(
      { projectId, requestId: "other-chat", title: "另一段对话" },
      principal,
    );
    daemon.store.plans.setModelPolicy(
      {
        projectId,
        requestId: "local-model",
        policy: {
          provider: "local",
          modelId: model,
          stages: ["planning"],
          location: "local",
          enabled: true,
        },
      },
      principal,
    );
    const address = await daemon.start();
    browser = await chromium.launch({
      executablePath:
        process.env.AVE_TEST_CHROMIUM ??
        [
          chromium.executablePath(),
          "/usr/lib/chromium/chromium",
          "/opt/google/chrome/chrome",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ].find(existsSync),
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
    url.searchParams.set("wsUrl", address.wsUrl);
    url.searchParams.set("token", address.ownerToken);
    await page.goto(url.href);
    const rail = page.getByLabel("项目与素材栏", { exact: true });
    await rail.getByRole("button", { name: "新聊天", exact: true }).click();
    const stream = page.locator(".ave-agent-stream");
    const row = stream.locator("article[data-request-id]");
    const commentary = row.locator("[data-commentary-id]");
    const answer = row.locator('[data-phase="final_answer"]');
    const tools = row.locator("details.ave-run-activity");
    const otherChat = rail.getByRole("button", {
      name: "另一段对话",
      exact: true,
    });
    const originalChat = rail.getByRole("button", {
      name: prompt,
      exact: true,
    });
    await page.getByLabel("Agent 剪辑指令", { exact: true }).fill(prompt);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => lastTools.length).toBe(1);
    await row.waitFor();
    expect(await answer.count()).toBe(0);
    expect(await commentary.count()).toBe(0);
    turns[0].release();
    await expect.poll(() => lastTools.length).toBe(2);
    await expect
      .poll(() => commentary.allInnerTexts())
      .toEqual(stages.slice(0, 1));
    const firstId = await commentary.first().getAttribute("data-commentary-id");
    expect(firstId).toBeTruthy();
    if (await tools.evaluate((el: HTMLDetailsElement) => el.open))
      await tools.locator("summary").click();
    expect(await commentary.first().isVisible()).toBe(true);
    expect(await row.getByText(stages[0], { exact: true }).count()).toBe(1);
    expect(await answer.count()).toBe(0);
    // Rehydrate while the model is blocked on the second turn.
    await page.reload();
    await expect
      .poll(() => commentary.allInnerTexts())
      .toEqual(stages.slice(0, 1));
    expect(await commentary.first().getAttribute("data-commentary-id")).toBe(
      firstId,
    );
    expect(await answer.count()).toBe(0);
    await otherChat.click();
    await expect
      .poll(() => stream.locator("[data-request-id]").count())
      .toBe(0);
    turns[1].release();
    await expect.poll(() => lastTools.length).toBe(3);
    expect(await stream.getByText(stages[1], { exact: true }).count()).toBe(0);
    await originalChat.click();
    await expect.poll(() => commentary.allInnerTexts()).toEqual(stages);
    expect(await answer.count()).toBe(0);
    expect(await tools.locator("[data-commentary-id]").count()).toBe(0);
    if (!(await tools.evaluate((el: HTMLDetailsElement) => el.open)))
      await tools.locator("summary").click();
    await tools.getByText("读取项目信息", { exact: true }).waitFor();
    await tools.getByText("查看对象编辑", { exact: true }).waitFor();
    expect(await tools.locator('li[data-state="failed"]').count()).toBe(0);
    for (const text of stages)
      expect(await tools.getByText(text, { exact: true }).count()).toBe(0);
    expect(lastTools).toEqual([
      undefined,
      "get_project_snapshot",
      "get_object_edits",
    ]);
    const ids = await commentary.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-commentary-id")),
    );
    expect(new Set(ids).size).toBe(2);

    // An in-progress public message is a searchable jump target itself.
    await page.getByRole("button", { name: "查找对话或跳至提问" }).click();
    const finder = page.getByRole("dialog", { name: "查找对话" });
    await finder.getByRole("searchbox").fill("我再查看");
    await finder.getByRole("button", { name: /我再查看/ }).click();
    await expect
      .poll(() => row.evaluate((el) => el === document.activeElement))
      .toBe(true);
    const highlight = await page.evaluate(() => {
      const word = CSS.highlights
        .get("ave-reading-match")
        ?.values()
        .next().value;
      return {
        text: word?.toString(),
        message: word?.startContainer.parentElement
          ?.closest("[data-commentary-id]")
          ?.getAttribute("data-commentary-id"),
      };
    });
    expect(highlight).toEqual({ text: "我再查看", message: ids[1] });

    // Check the live turn in the compact layout and on a second high-DPI client.
    await page.setViewportSize({ width: 800, height: 700 });
    const retina = await browser.newPage({
      viewport: { width: 800, height: 700 },
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    try {
      await retina.goto(url.href);
      await retina.getByRole("button", { name: "主页", exact: true }).click();
      await retina.getByRole("button", { name: prompt, exact: true }).click();
      for (const [surface, dpr] of [
        [page, 1],
        [retina, 2],
      ] as const) {
        const projects = surface.getByRole("button", {
          name: "显示或收起项目与素材",
          exact: true,
        });
        expect(await projects.getAttribute("aria-pressed")).toBe("true");
        await projects.click();
        await expect
          .poll(() => projects.getAttribute("aria-pressed"))
          .toBe("false");
        expect(
          await surface.getByLabel("项目与素材栏", { exact: true }).isVisible(),
        ).toBe(false);
        const visibleStages = surface.locator(
          '.ave-agent-stream [data-phase="commentary"][data-commentary-id]',
        );
        await expect.poll(() => visibleStages.allInnerTexts()).toEqual(stages);
        const bounds = await visibleStages.evaluateAll((elements) => ({
          dpr: devicePixelRatio,
          fits:
            document.documentElement.scrollWidth <= innerWidth &&
            elements.every((el) => {
              const r = el.getBoundingClientRect();
              return (
                r.width > 0 &&
                r.left >= 0 &&
                r.right <= innerWidth &&
                r.bottom > 0 &&
                r.top < innerHeight
              );
            }),
        }));
        expect(bounds).toEqual({ dpr, fits: true });
        expect(
          await surface
            .locator('.ave-agent-stream [data-phase="final_answer"]')
            .count(),
        ).toBe(0);
      }
    } finally {
      await retina.close();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "显示或收起项目与素材", exact: true }).click();
    turns[2].release();
    await expect.poll(() => answer.allInnerTexts()).toEqual([final]);
    // Check the actual DOM order and multiplicity of user-visible phase rows.
    const phases = row.locator(
      '[data-commentary-id], [data-phase="final_answer"]',
    );
    await expect.poll(() => phases.allInnerTexts()).toEqual([...stages, final]);
    expect(await row.getByText(final, { exact: true }).count()).toBe(1);
    await otherChat.click();
    await expect
      .poll(() => stream.locator("[data-request-id]").count())
      .toBe(0);
    await page.reload();
    await expect
      .poll(() => page.getByLabel("当前聊天", { exact: true }).innerText())
      .toBe("另一段对话");
    expect(await stream.getByText(final, { exact: true }).count()).toBe(0);
    await originalChat.click();
    await expect.poll(() => phases.allInnerTexts()).toEqual([...stages, final]);
    expect(
      await commentary.evaluateAll((els) =>
        els.map((el) => el.getAttribute("data-commentary-id")),
      ),
    ).toEqual(ids);
    expect(await row.getByText(final, { exact: true }).count()).toBe(1);
    const snapshot = daemon.store.projects.getProjectSnapshot(
      projectId,
      principal,
    );
    const stored = snapshot.planningRuns?.find((run) => run.prompt === prompt);
    expect(stored?.state).toBe("settled");
    expect(stored?.detail).toBe(final);
    expect(stored?.conversationId).toBe(
      project.conversations![0].conversationId,
    );
    expect(stored?.commentary?.map((item) => item.text)).toEqual(stages);
    expect(stored?.commentary?.map((item) => item.eventId)).toEqual(ids);
    expect(BigInt(stored!.commentary![1].seq)).toBeGreaterThan(
      BigInt(stored!.commentary![0].seq),
    );
    expect(errors).toEqual([]);
  } finally {
    for (const turn of turns) turn.release();
    await browser?.close();
    await daemon?.stop();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 45_000);
