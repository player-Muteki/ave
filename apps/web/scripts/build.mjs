import { build } from "esbuild";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = root + "dist/";
await mkdir(out, { recursive: true });
await Promise.all([
  copyFile(root + "src/index.html", out + "index.html"),
  cp(root + "assets/fonts", out + "fonts", { recursive: true }),
  build({
    absWorkingDir: root,
    entryPoints: { app: "src/index.tsx" },
    loader: { ".svg": "dataurl" }, bundle: true, outdir: "dist", target: "chrome136", format: "esm", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true, legalComments: "external", logLevel: "info",
    external: ["/fonts/*", "./speech/transformers.min.js"],
  }),
]);

// The optional offline speech pack is prepared separately from the UI build.
const speech = out + "speech/";
const runtime = root + "preview/node_modules/@huggingface/transformers/dist/";
await rm(speech, { recursive:true, force:true });
if (existsSync(runtime)) {
  await mkdir(speech, {recursive:true});
  for (const file of ["transformers.min.js","ort-wasm-simd-threaded.jsep.mjs","ort-wasm-simd-threaded.jsep.wasm"])
    await copyFile(runtime + file, speech + file);
}
