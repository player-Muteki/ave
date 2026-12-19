import { join } from "node:path";
import { binaries, run } from "../src/runtime.js";

export async function testClip(root: string) {
  const file = join(root, "场景 A.mp4");
  await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001",
    "-f", "lavfi", "-i", "sine=f=440:r=48000", "-t", "2", "-c:v", "libx264", "-threads", "2",
    "-c:a", "aac", file,
  ]);
  return file;
}
