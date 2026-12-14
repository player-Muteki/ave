import { it, expect, vi } from "vitest";
import type { ChatMessage, Clip, Job, Project, Review, StudioEvent } from "@ave/contracts";
import { Library, seekSeconds, previewAt, previewFrame, qualityDetails, reviewEvidence, sourceAt, timecode, toFrame, toSeconds } from "../src/review.js";

it("links identical contact sheets to the right turn and revision, even with paged history", () => {
  const thumbnail = { sha256: "a".repeat(64), mediaType: "image/jpeg", bytes: "240" };
  const message: ChatMessage = { id: "m", turn: "turn", at: 1, kind: "review", text: "通过", frames: [21], thumbnail };
  const first = { id: "one", turn: message.turn, revision: "previous", thumbnail, frames: [21] } as Review;
  const second = { ...first, id: "two", revision: "current" };
  const current = { ...message, reviewId: second.id };
  expect(reviewEvidence(current, [first, second])).toEqual(second);
  expect(reviewEvidence(current, [first])).toEqual({ id: second.id, thumbnail, frames: [21] });
  expect(reviewEvidence(current, [{ ...second, turn: "other" }])).toBeUndefined();
  expect(reviewEvidence(message, [first, second])).toBeUndefined();
  expect(reviewEvidence(message, [first])).toEqual(first);
  expect(reviewEvidence({ ...current, kind: "tool" }, [second])).toBeUndefined();
});

it("exposes measured stream timings and keeps older QA reports free of invented measurements", () => {
  const base = { decodedFrames: 0, video: false, audio: true, streams: 1, duration: 2, checkedAt: 1 };
  expect(qualityDetails(base)).toEqual({ summary: "解码复查 · 1 路流 · 2.000 秒", lines: [] });
  const measured = qualityDetails({ ...base, loudness: { targetLufs: -16, integratedLufs: -16.1, truePeakDbtp: -.9 } });
  expect(measured.lines).toContain("综合响度 -16.1 LUFS · 目标 -16.0 LUFS · 真峰值 -0.9 dBTP");
  const silent = qualityDetails({ ...base, loudness: { integratedLufs: null, truePeakDbtp: null } });
  expect(silent.lines[0]).toContain("无有效响度读数");
  expect(silent.lines[0]).not.toContain("-70");
  const result = qualityDetails({ ...base, decodedFrames: 48, width: 320, height: 180, video: true, streams: 2,
    timing: [
      { type: "video", codec: "h264", start: 0, end: 2.002, maxDrift: 0.000001, frames: 48, samples: 0 },
      { type: "audio", codec: "aac", start: 0, end: 2, maxDrift: 0.00041, frames: 94, samples: 96000 },
    ] });
  expect(result.summary).toContain("320×180 · 48 帧");
  expect(result.lines).toEqual([
    "视频 1 · H264 · 48 帧 · 0.000–2.002 秒 · 最大偏差 0.001 ms",
    "音频 1 · AAC · 96000 采样 · 0.000–2.000 秒 · 最大偏差 0.410 ms",
  ]);
});

const clip = {
  id: 1, item: 2, name: "走廊", enabled: true, signature: "", start: 48, end: 96,
  speed: 2, reverse: false, sourceIn: 254016000000, sourceOut: 1270080000000, variable: false,
};
function project(id: string, clips: Clip[] = [clip]) {
  return { id, activeBranch: id + "-branch", revision: id + "-revision", assets: [{ id: "source", item: 2 }],
    timeline: { frames: 96, fps: { num: 24, den: 1 }, tracks: [{ kind: "video", clips }] } } as unknown as Project;
}

it("maps only verified local previews back to their own revision and keeps overlapping playback stable", () => {
  const p = project("a");
  const range = { start: 42, end: 66 };
  const part = { id: "part", project: p.id, revision: p.revision, input: { kind: "preview", range },
    status: "succeeded", result: { qa: { decodedFrames: 24 } } } as Job;
  const second = { ...part, id: "second", input: { kind: "preview", range: { start: 48, end: 72 } } } as Job;
  const full = { ...part, id: "full", input: { kind: "preview" }, result: { qa: { decodedFrames: 96 } } } as Job;
  const captioned = { ...p, captionCount: 3 };
  expect(previewAt(captioned, [part, full], 54).job).toBeUndefined();
  const withText = { ...part, input: { kind: "preview", range, burnCaptions: true } } as Job;
  expect(previewAt(captioned, [part, full, withText], 54).job).toBe(withText);
  expect(previewAt(p, [part], 41).job).toBeUndefined();
  expect(previewAt(p, [part], 66).job).toBeUndefined();
  expect(previewAt(p, [part], 42)).toMatchObject({ job: part, range, seconds: 0 });
  expect(previewAt(p, [part], 54).seconds).toBe(.5);
  expect(previewFrame(p, .5, range)).toBe(54);
  expect(previewFrame(p, 1, range)).toBe(65);
  expect(previewAt(p, [second, part], 54, "part").job).toBe(part);
  expect(previewAt(p, [second, part, full], 54).job).toBe(full);
  expect(previewAt(p, [part, { ...full, status: "running", result: undefined }], 54).job).toBe(part);
  expect(previewAt(p, [{ ...part, result: undefined }, { ...part, project: "other" }, { ...part, revision: "old" },
    { ...part, status: "failed" }, { ...part, result: { qa: { decodedFrames: 11 } } } as Job], 54).job).toBeUndefined();
});

it("keeps every quantized player seek inside the requested frame even at fractional frame rates", () => {
  for (const rate of [{ num: 24, den: 1 }, { num: 240, den: 1 }, { num: 30000, den: 1001 }, { num: 24000, den: 1001 }]) {
    for (const scale of [1000, 1_000_000] as const) {
      expect(seekSeconds(0, scale)).toBe(0);
      for (const n of [1, 2, 13, 25, 29, 241, 846397]) {
        const exact = toSeconds(n, rate);
        const rounded = Math.trunc(seekSeconds(exact, scale) * scale);
        // A media seek may cross the microsecond boundary a second time.
        const clock = (scale === 1000 ? rounded : rounded - 1) / scale;
        expect(clock).toBeGreaterThanOrEqual(exact);
        expect(clock).toBeLessThan(toSeconds(n + 1, rate));
        expect(toFrame(clock, rate)).toBe(n);
      }
    }
  }
});

it("synchronizes half-open source intervals and reverse playback in FilmCraft ticks", () => {
  expect(sourceAt(project("a"), 47)).toBeUndefined();
  expect(sourceAt(project("a"), 48)?.seconds).toBe(1);
  expect(sourceAt(project("a"), 60)?.seconds).toBe(2);
  expect(sourceAt(project("a", [{ ...clip, reverse: true }]), 95)?.seconds).toBeCloseTo(1);
  expect(sourceAt(project("a"), 96)).toBeUndefined();
  expect(sourceAt(project("a", [{ ...clip, variable: true }]), 60)).toBeUndefined();
  expect(timecode(60, { num: 24, den: 1 })).toBe("00:00:02:12");
  const fps = { num: 30000, den: 1001 };
  expect(toFrame(toSeconds(846397, fps), fps)).toBe(846397);
});

it("shows reused jobs outside the first page without skipping history or losing updates", async () => {
  const p = project("a");
  const older = { id: "cached", project: p.id, revision: p.revision, input: { kind: "preview" }, status: "succeeded" } as Job;
  const recent = Array.from({ length: 100 }, (_, i) => ({ ...older, id: "j" + i, revision: "other" }));
  const extra = { ...older, id: "missing", revision: "other" };
  let result = older;
  const call = vi.fn(async (method: string, params: any) => {
    if (method === "project.list") return [p];
    if (method === "project.get") return p;
    if (method === "job.get") return result;
    if (method === "job.list") return params.offset ? [extra, result] : recent;
    if (method === "chat.page") return { turn: null, messages: [], more: false };
    if (method === "review.current") return null;
    return [];
  });
  const library = new Library(call as any);
  library.open();
  await vi.waitFor(() => expect(library.get().jobs.length).toBe(100));
  library.includeJob({ ...older, project: "other" });
  expect(library.get().jobs).toHaveLength(100);
  library.includeJob(older);
  expect(previewAt(p, library.get().jobs, 22).job?.id).toBe(older.id);
  result = { ...older, status: "failed", error: "任务产物已损坏" };
  library.event({ kind: "job", project: p.id, seq: 5, ref: older.id, status: "failed" } as StudioEvent);
  await vi.waitFor(() => expect(previewAt(p, library.get().jobs, 22).job).toBeUndefined());
  await library.more("jobs");
  expect(call).toHaveBeenCalledWith("job.list", { project: p.id, offset: 100 });
  expect(library.get().jobs).toEqual([...recent, extra, result]);
  expect(library.get().moreJobs).toBe(false);
  library.pause();
});

it("drops late replies from the previous project and coalesces deltas without polling", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const call = vi.fn(async (method: string, params: any) => {
    if (method === "project.get") {
      if (params.project === "a") await gate;
      return project(params.project);
    }
    if (method === "project.list") return [{ id: "a" }, { id: "b" }];
    if (method === "chat.page") return { turn: null, messages: [], more: false };
    if (method === "review.current") return null;
    return [];
  });
  const library = new Library(call as any);
  library.open();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("project.get", { project: "a" }));
  library.select("b");
  release();
  await vi.waitFor(() => expect(library.get().project?.id).toBe("b"));
  call.mockClear();
  for (let i = 0; i < 50; i++)
    library.event({ kind: "conversation", project: "b", branch: "b-branch", seq: i + 1 } as StudioEvent);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  expect(call).toHaveBeenCalledWith("chat.page", { project: "b", branch: "b-branch" });
  library.pause();
  expect(library.get().project?.id).toBe("b");
});
