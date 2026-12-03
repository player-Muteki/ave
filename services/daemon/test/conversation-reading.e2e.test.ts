import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { AveDaemon } from "../src/index.js";

it("restores the chat reading anchor and tool disclosure, pages upwards, and finds an unmounted reply", async () => {
  const home = await mkdtemp(
    path.join(os.tmpdir(), "ave-conversation-reading-"),
  );
  const daemon = await AveDaemon.create({ aveHome: home });
  const browser = await chromium.launch({
    executablePath:
      process.env.AVE_TEST_CHROMIUM ??
      [
        chromium.executablePath(),
        "/usr/lib/chromium/chromium",
        "/opt/google/chrome/chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ].find(existsSync),
  });
  try {
    const principal = daemon.ownerPrincipal();
    const project = daemon.store.projects.createProject({
      principal,
      requestId: "read-project",
      title: "历史定位",
      automaticExecution: true,
    });
    const projectId = project.projectId;
    const original = project.conversations![0];
    const second = daemon.store.projects.createConversation(
      { projectId, requestId: "read-second", title: "另一段聊天" },
      principal,
    );
    for (let n = 1; n <= 66; n++) {
      const runId = `read-${n}`;
      daemon.store.jobs.recordExternalEvent(
        projectId,
        "run.running",
        {
          runId,
          conversationId: original.conversationId,
          prompt: n === 8 ? "场景说明\n".repeat(22) + "最后一幕" : `问题 ${n}`,
        },
        principal,
      );
      daemon.store.jobs.recordExternalEvent(
        projectId,
        "run.settled",
        {
          runId,
          detail: `答复 #${n}。 ` + "片段需要保留原声音轨。".repeat(20),
        },
        principal,
      );
    }
    daemon.store.projects.createProject({
      principal,
      requestId: "read-project-next",
      title: "切换项目",
      automaticExecution: true,
    });
    const addr = await daemon.start();
    const url = pathToFileURL(path.resolve("apps/web/dist/browser/index.html"));
    url.searchParams.set("wsUrl", addr.wsUrl);
    url.searchParams.set("token", addr.ownerToken);
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    await page.goto(url.href);
    const stream = page.locator(".ave-agent-stream");
    const rows = stream.locator("[data-request-id]");
    await expect.poll(() => rows.count()).toBe(20);
    await stream.evaluate((el) => {
      el.scrollTop = el.scrollHeight / 2;
    });
    await page.waitForFunction(
      () => !!document.querySelector(".ave-scroll-bottom-btn"),
    );
    await stream.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect.poll(() => rows.count()).toBe(40);
    await expect
      .poll(() => stream.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(100);
    const openFinder = page.getByRole("button", { name: "查找对话或跳至提问" });
    await openFinder.click();
    const dialog = page.getByRole("dialog", { name: "查找对话" });
    await dialog.getByRole("searchbox").fill("答复 #2。");
    await dialog.getByRole("button", { name: /答复 #2。/ }).click();
    const row = stream.locator('[data-request-id="read-2"]');
    await expect
      .poll(() => row.evaluate((el) => el === document.activeElement))
      .toBe(true);
    expect(
      await page.evaluate(() =>
        CSS.highlights
          .get("ave-reading-match")
          ?.values()
          .next()
          .value?.toString(),
      ),
    ).toBe("答复 #2。");
    await expect.poll(() => rows.count()).toBeLessThanOrEqual(20);
    const disclosure = row.locator("details").first();
    await disclosure.locator("summary").click();
    await expect
      .poll(() => disclosure.evaluate((el) => (el as HTMLDetailsElement).open))
      .toBe(true);
    const previousOffset = await row.evaluate(
      (el) => el.getBoundingClientRect().top,
    );
    await page.getByRole("button", { name: second.title, exact: true }).click();
    await expect.poll(() => rows.count()).toBe(0);
    await page
      .getByRole("button", { name: original.title, exact: true })
      .click();
    await expect
      .poll(() => disclosure.evaluate((el) => (el as HTMLDetailsElement).open))
      .toBe(true);
    await expect
      .poll(async () => Math.abs((await row.boundingBox())!.y - previousOffset))
      .toBeLessThan(5);
    await page
      .locator(".ave-project-item")
      .filter({ hasText: "切换项目" })
      .click();
    await expect.poll(() => rows.count()).toBe(0);
    await page
      .locator(".ave-project-item")
      .filter({ hasText: "历史定位" })
      .click();
    await expect
      .poll(() => disclosure.evaluate((el) => (el as HTMLDetailsElement).open))
      .toBe(true);
    await expect
      .poll(async () => Math.abs((await row.boundingBox())!.y - previousOffset))
      .toBeLessThan(5);
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    const top = await stream.boundingBox();
    const control = await latest.boundingBox();
    expect(control!.y + control!.height).toBeLessThanOrEqual(top!.y + 1);
    await latest.click();
    await expect
      .poll(() => rows.last().getAttribute("data-request-id"))
      .toBe("read-66");
    await page.keyboard.press("Control+f");
    await dialog.getByRole("searchbox").fill("");
    await dialog.getByRole("button", { name: "问题 60", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (document.activeElement as HTMLElement)?.dataset.requestId,
        ),
      )
      .toBe("read-60");
    await openFinder.click();
    await dialog.getByRole("searchbox").fill("最后一幕");
    await dialog.getByRole("button", { name: /最后一幕/ }).click();
    const longPrompt = stream.locator(
      '[data-request-id="read-8"] .ave-user-prompt-body',
    );
    await expect
      .poll(() => longPrompt.getAttribute("data-expanded"))
      .toBe("true");
    await expect
      .poll(() =>
        stream.evaluate((el) => {
          const range = CSS.highlights.get("ave-reading-match")?.values().next()
            .value as Range | undefined;
          if (!range) return false;
          const rect = range.getBoundingClientRect(),
            viewport = el.getBoundingClientRect();
          return rect.top >= viewport.top - 2 && rect.bottom <= viewport.bottom;
        }),
      )
      .toBe(true);
  } finally {
    await browser.close();
    await daemon.stop();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
