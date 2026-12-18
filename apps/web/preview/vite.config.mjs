import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
const here = path => fileURLToPath(new URL(path, import.meta.url));
const packages = "../../../packages/";
export default {
  publicDir: "../assets",
  server: { fs: { allow: [here("../"), here(packages + "client-sdk/src"), here(packages + "contracts/src")] } },
  resolve: {
    dedupe: ["react", "react-dom", "lucide-react", "zod", "qrcode"],
    alias: [
      { find: "./speech/transformers.min.js", replacement: here("./node_modules/@huggingface/transformers/dist/transformers.min.js") },
      { find: "./composer-files.js", replacement: here("./composer-files.jsx") },
      { find: "@ave/client-sdk", replacement: here(packages + "client-sdk/src/review.ts") },
      { find: "@ave/contracts", replacement: here(packages + "contracts/src/index.ts") },
    ]
  },
  define: { __SAMPLE__: JSON.stringify(existsSync(here("flower.mp4")) ? "/flower.mp4" :
    "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4") },
  esbuild: { jsx: "automatic" },
};
