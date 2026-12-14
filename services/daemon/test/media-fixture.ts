import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import type { FrameRange, Project } from "@ave/contracts";
import type { Studio } from "../src/studio.js";
import { binaries, run } from "../src/process.js";

export async function testClip(root: string) {
  const file = join(root, "场景 A.mp4");
  await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001",
    "-f", "lavfi", "-i", "sine=f=440:r=48000", "-t", "2", "-c:v", "libx264", "-threads", "2",
    "-c:a", "aac", file,
  ]);
  return file;
}

export async function checkPatch(s: Studio, project: Project, job: string, range: FrameRange) {
  const after = await s.attachResult(project.id, project.version, job);
  const patch = after.assets.at(-1)!;
  expect(after.assets).toHaveLength(project.assets.length + 1);
  expect(after.timeline.frames).toBe(project.timeline.frames);
  const path = new ContentAddressedStore(join(s.root, "cas")).pathFor(patch.source);
  const rgb = (file: string) => run(binaries.ffmpeg, [
    "-v", "error", "-i", file, "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ]);
  const decoded = await rgb(path);
  const placed = await s.edit(after.id, after.version, [
    { id: "timeline.place", params: { item: patch.item, frame: range.start, track: "V2" } },
  ]);
  const stride = patch.info.width * patch.info.height * 3;
  for (let i = 0; i < range.end - range.start; i++) {
    const file = join(s.root, "frame-" + i + ".png");
    await writeFile(file, await s.renderFrame(placed.id, placed.revision, range.start + i));
    expect((await rgb(file)).equals(decoded.subarray(i * stride, (i + 1) * stride)), "frame " + i).toBe(true);
  }
  const preview = await s.waitForJob((await s.preview(placed.id, placed.version, range)).id);
  expect(preview, preview.error).toMatchObject({ status: "succeeded", result: { qa: { decodedFrames: range.end - range.start } } });
  const undo = await s.navigate(after.id, placed.version, "undo");
  expect(undo.revision).toBe(after.revision);
  expect((await s.navigate(after.id, undo.version, "undo")).revision).toBe(project.revision);
  return decoded;
}
