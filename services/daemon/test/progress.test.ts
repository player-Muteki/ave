import { it, expect } from "vitest";
import { GenerationProgress } from "../src/worker-output.js";

it("streams only measured diffusion steps, even if lines split or include library diagnostics", () => {
  const events: string[] = [];
  const run = new GenerationProgress(7, v => events.push(v));
  run.accept(Buffer.from("ignored library text\nAVE1 0 5 1 2\nAVE"));
  run.accept(Buffer.from("1 0 5 2 2\r\nAVE1 5 7 1 1\nAVE1 done 6\n"));
  expect(events).toEqual([
    "Wan VACE · 第 1–5 帧 / 7 · 扩散 1/2",
    "Wan VACE · 第 1–5 帧 / 7 · 扩散 2/2",
    "Wan VACE · 第 6–7 帧 / 7 · 扩散 1/1",
  ]);
  expect(run.finish()).toEqual({ inferredFrames: 6 });
  const none = new GenerationProgress(1, () => expect.unreachable());
  none.accept(Buffer.from("AVE1 done 0\n"));
  expect(none.finish()).toEqual({ inferredFrames: 0 });
});

it.each(["AVE1 0 5 1 2\n", "AVE1 done 99\n", "AVE1 done 4\n",
  "AVE1 0 5 2 2\nAVE1 done 4\n", "AVE1 0 5 1 2\nAVE1 done 5\n",
  "AVE1 0 5 1 1\nAVE1 4 6 1 1\nAVE1 done 6\n", "AVE1 0 1 1 1\nAVE1 done 2\n",
  "AVE1 done 0\nAVE1 done 0\n"])("rejects missing or impossible progress %j", sample => {
  const run = new GenerationProgress(7, () => {});
  expect(() => { run.accept(Buffer.from(sample)); run.finish(); }).toThrow(/进度/);
});
