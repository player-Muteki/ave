import { build } from "esbuild";
import { copyFile, cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = root + "dist/";
await mkdir(out, { recursive: true });
await Promise.all([
  ...["index.html", "cut.html"].map(file => copyFile(root + "src/" + file, out + file)),
  cp(root + "assets/fonts", out + "fonts", { recursive: true }),
  build({
    absWorkingDir: root,
    entryPoints: { app: "src/index.tsx", cut: "src/cut-frame.ts" },
    bundle: true, outdir: "dist", target: "chrome136", format: "esm", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true, legalComments: "external", logLevel: "info",
    external: ["/fonts/*", "./filmcraft_web.js"],
  }),
]);
