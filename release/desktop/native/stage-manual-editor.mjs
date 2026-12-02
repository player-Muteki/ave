import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const source = path.join(root, ".tools/manual-editor/web/dist");
const dest = path.join(root, "apps/desktop/dist/manual-editor");
const index = await readFile(path.join(source, "index.html"), "utf8");
if (!index.includes("<title>AVE</title>") || !index.includes("</head>")) {
  throw new Error("桌面打包需要已换成 AVE 标识的手动剪辑构建。");
}
await cp(source, dest, { recursive: true });
await build({
  entryPoints: [fileURLToPath(new URL("./manual-editor-host.js", import.meta.url))],
  bundle: true, format: "iife", platform: "browser", outfile: path.join(dest, "ave-host.js"),
});
await writeFile(path.join(dest, "index.html"), index.replace("</head>", '  <script defer src="ave-host.js"></script>\n</head>'));
