import { it, expect } from "vitest";
import type { Project, Job } from "@ave/contracts";
import { programAt, targetAt } from "../src/monitor.js";

function project(reverse = false) {
  return {
    revision: "v2", assets: [{ id: "a", item: 4 }],
    timeline: { frames: 96, fps: { num: 24, den: 1 }, tracks: [{ kind: "video",
      clips: [{ enabled: true, item: 4, start: 48, end: 96, reverse,
        sourceIn: 254016000000, sourceOut: 1270080000000, speed: 2 }] }] },
  } as unknown as Project;
}
const preview = { input: { kind: "preview" }, status: "succeeded", revision: "v2", id: "fresh" } as Job;
const proxy = { input: { kind: "proxy", asset: "a" }, status: "succeeded", revision: "v1", id: "source" } as Job;

it("uses only the requested revision and a full preview, while a matching immutable proxy can be reused", () => {
  const jobs = [
    { ...preview, revision: "v1", id: "old" },
    { ...preview, input: { kind: "preview", range: { start: 1, end: 30 } }, id: "part" } as Job,
    { ...proxy, status: "cancelled" } as Job, proxy, preview,
  ];
  expect(targetAt(project(), jobs, 57, false)?.job?.id).toBe("fresh");
  expect(targetAt(project(), jobs, 57, true)?.job?.id).toBe("source");
  expect(targetAt(project(), jobs, 23, true)).toBeUndefined();
  expect(targetAt(project(), [], 60, false)?.seconds).toBe(2.5);
  expect(targetAt(project(), [], 60, true)?.seconds).toBe(2);
});

it("keeps a photo static across the clip and supports an audio-only timeline", () => {
  const p = project();
  p.assets[0].info = { frames: 1, video: true, audio: false } as Project["assets"][number]["info"];
  for (const frame of [48, 57, 95]) {
    const target = targetAt(p, [proxy], frame, true)!;
    expect(target).toMatchObject({ asset: "a", still: true, seconds: 0 });
    expect(programAt(p, 0, target.clip, undefined, target.still ? frame : undefined)).toBe(frame);
  }
  p.timeline.tracks[0].kind = "audio";
  p.assets[0].info = { frames: null, video: false, audio: true } as Project["assets"][number]["info"];
  expect(targetAt(p, [proxy], 60, true)).toMatchObject({ asset: "a", seconds: 2 });
  p.timeline.tracks[0].muted = true;
  expect(targetAt(p, [proxy], 60, true)).toBeUndefined();
});

it("compares local review videos to the same source instant without crossing the preview boundary", () => {
  const p = project(), range = { start: 48, end: 72 };
  const job = { ...preview, id: "local", input: { kind: "preview", range }, result: { qa: { decodedFrames: 24 } } } as Job;
  const local = targetAt(p, [job], 60, false)!;
  expect(local).toMatchObject({ job, range, seconds: .5 });
  expect(programAt(p, local.seconds, local.clip, local.range)).toBe(60);
  expect(programAt(p, 1, local.clip, local.range)).toBe(71);
  expect(targetAt(p, [proxy, job], 60, true)).toMatchObject({ job: proxy, seconds: 2 });
  expect(targetAt(p, [job], 72, false)?.job).toBeUndefined();
  const rendering = { ...preview, status: "running" } as Job;
  expect(targetAt(p, [rendering, job], 60, false, job.id)).toMatchObject({ job, range, full: rendering });
  expect(targetAt(p, [preview, job], 60, false, job.id)).toMatchObject({ job, range, full: preview });
  expect(targetAt(p, [preview, job], 60, false)).toMatchObject({ job: preview, seconds: 2.5 });
});

it("keeps the comparison in the same clip and maps reverse and trimmed clips back to program frames", () => {
  for (const reverse of [true, false]) {
    const p = project(reverse);
    for (const frame of [48, 49, 57, 76, 95]) {
      const target = targetAt(p, [proxy], frame, true)!;
      expect(programAt(p, target.seconds, target.clip)).toBe(frame);
      expect(programAt(p, 100, target.clip)).toBe(reverse ? 48 : 95);
      expect(programAt(p, 0, target.clip)).toBe(reverse ? 95 : 48);
    }
    expect(programAt(p, 0)).toBe(0);
    expect(programAt(p, 4)).toBe(95);
  }
});
