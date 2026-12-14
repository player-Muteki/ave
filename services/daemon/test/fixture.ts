import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { Studio, type StudioOptions } from "../src/studio.js";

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
