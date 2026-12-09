import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

function launchBrowser() {
  const executablePath = process.env.AVE_TEST_CHROMIUM ?? [
    chromium.executablePath(), "/usr/lib/chromium/chromium", "/opt/google/chrome/chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find(existsSync);
  return chromium.launch({ executablePath });
}

it("checks the decoded foreground and background in Chromium before importing a static PNG", async () => {
  const code = await build({ entryPoints: ["apps/web/src/components/person-png.ts"], write: false,
    format: "iife", globalName: "PersonPng" });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: code.outputFiles[0]!.text });
    const results = await page.evaluate(async () => {
      const { validatePersonPng } = (window as Window & { PersonPng: typeof import("../src/components/person-png.js") }).PersonPng;
      async function check(blob: Blob) {
        try { await validatePersonPng(new File([blob], "cutout.png", { type: "image/png" })); return "ok"; }
        catch (err) { return (err as Error).message; }
      }
      const canvas = document.createElement("canvas");
      canvas.width = 12;
      canvas.height = 150;
      const ctx = canvas.getContext("2d")!;
      const encode = (type = "image/png") => new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), type));
      const blank = await check(await encode());
      ctx.fillRect(0, 0, 12, 150);
      const opaque = await check(await encode());
      // Two separate strips are needed to see both the opaque subject and its transparent background.
      ctx.clearRect(0, 149, 12, 1);
      const valid = await encode();
      const visible = await check(valid);
      const renamedJpeg = await check(await encode("image/jpeg"));
      const badPixels = new Uint8Array(await valid.arrayBuffer());
      // Break the zlib header inside IDAT while leaving the signature, dimensions and chunk lengths intact.
      for (let offset = 8; offset < badPixels.length - 12;) {
        const view = new DataView(badPixels.buffer);
        if (view.getUint32(offset + 4) === 0x49444154) { badPixels[offset + 8] = 0; break; }
        offset += view.getUint32(offset) + 12;
      }
      const corrupted = await check(new Blob([badPixels]));
      const tooWide = new Uint8Array(await valid.arrayBuffer());
      new DataView(tooWide.buffer).setUint32(16, 4097);
      const dimensions = await check(new Blob([tooWide]));
      const truncated = await check(valid.slice(0, -1));
      return { blank, opaque, visible, renamedJpeg, corrupted, dimensions, truncated };
    });
    expect(results.visible).toBe("ok");
    expect(results.blank).toContain("完全透明");
    expect(results.opaque).toContain("没有完全透明");
    expect(results.renamedJpeg).toContain("无法解码");
    expect(results.corrupted).toMatch(/无法解码|完全透明/);
    expect(results.truncated).toContain("无法解码");
    expect(results.dimensions).toContain("4096");
  } finally { await browser.close(); }
});

it("reopens the file chooser after cancelling and accepts another cutout after a successful import", async () => {
  const script = await build({ stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PersonAssetDialog } from "./apps/web/src/components/PersonAssetDialog.tsx";
    createRoot(document.querySelector("main")).render(<PersonAssetDialog open projectTitle="测试"
      initialText="" onImport={file => window.importFixture(file.name)} onOpenChatGpt={async () => {}} onClose={() => {}} />);
  ` }, bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' } });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const imports: string[] = [];
    await page.exposeFunction("importFixture", (name: string) => { imports.push(name); return "asset-" + imports.length; });
    await page.setContent("<main></main>");
    await page.addScriptTag({ content: script.outputFiles[0]!.text });
    const open = page.getByRole("button", { name: "导入人物 PNG" });
    const input = page.getByLabel("选择人物 PNG");
    let choices = 0;
    page.on("filechooser", () => { choices++; });
    await open.dblclick();
    await expect.poll(() => choices).toBe(1);
    await input.dispatchEvent("cancel");
    expect(imports).toEqual([]);
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 2;
      canvas.height = 1;
      canvas.getContext("2d")!.fillRect(0, 0, 1, 1);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    for (const name of ["first.png", "second.png"]) {
      const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), open.click()]);
      await fileChooser.setFiles({ name, mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      await page.getByRole("status").filter({ hasText: name }).waitFor();
      await page.getByRole("button", { name: "选择其他人物 PNG" }).click();
    }
    expect(choices).toBe(3);
    expect(imports).toEqual(["first.png", "second.png"]);
  } finally { await browser.close(); }
});
