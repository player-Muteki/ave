import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { Studio, type StudioOptions } from "../src/studio.js";

export function nativeSnapshot() {
  return {
    format: "ave", schemaVersion: 1, assets: [],
    fonts: [{ id: "font", sha256: "b".repeat(64) }],
    sequence: {
      id: "sequence", size: [160, 90], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "captions", kind: "caption", cues: [
        { id: "line-1", frames: [0, 1], text: "原生测试", fontId: "font" },
      ] }],
    },
    constraints: [], annotations: [],
  };
}

const opened: Studio[] = [];
const roots: string[] = [];
export async function studio(options: Partial<StudioOptions> = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), "ave-test-"));
  if (!options.root) roots.push(root);
  const service = await Studio.open({ ...options, root });
  opened.push(service);
  return service;
}

afterEach(async () => {
  for (const service of opened.splice(0)) await service.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
