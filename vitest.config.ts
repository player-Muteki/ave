import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@ave/contracts/native": fileURLToPath(new URL("./packages/contracts/src/native-index.ts", import.meta.url)),
      ...Object.fromEntries(
        [
          "packages/contracts", "packages/protocol", "packages/client-sdk",
          "packages/project-model", "packages/ave-engine",
          "storage/cas", "services/daemon",
        ].map(
          (path) => ["@ave/" + path.split("/")[1], fileURLToPath(new URL("./" + path + "/src/index.ts", import.meta.url))],
        ),
      ),
    },
  },
  test: {
    include: ["{packages,storage,services,apps}/*/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    // Live model fixtures and video renders share the same host memory budget.
    maxWorkers: process.env.AVE_SAM2_WEIGHTS || process.env.AVE_ASR_MODEL || process.env.AVE_DEMUCS_MODEL ? 1 : 2,
  },
});
