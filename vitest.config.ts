import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["ave-source", "import", "default"],
  },
  test: {
    // The media E2E suites each spawn real FFmpeg encodes (and one drives Chromium).
    // With vitest's default fan-out over 22 files this host answers FFmpeg's
    // `pthread_create` with EAGAIN ("Resource temporarily unavailable") and every
    // such test fails before its assertions run; two workers keep the documented
    // `npm test` gate green while the whole suite still finishes in ~14s.
    maxWorkers: 2,
    include: [
      "packages/**/*.test.ts",
      "storage/**/*.test.ts",
      "services/**/*.test.ts",
      "apps/**/*.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "downstream/**",
      "vendor/**",
      "paseo/**",
      "pi/**",
      "filmcraft/**",
      "references/**",
    ],
  },
});
