import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Project, Turn } from "@ave/contracts";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import type { Studio } from "../src/studio.js";

const notes = { rhythm: "节奏正常", continuity: "接缝已检查", light: "光影自然", captions: "无遮挡", audio: "音量连续" };
const turnFor = (p: Project): Turn => ({
  id: randomUUID(), project: p.id, branch: p.activeBranch, createdAt: Date.now(), mode: "edit", status: "running",
});

async function watch(s: Studio, p: Project, turn: Turn, frames?: number[]) {
  const job = await s.waitForJob((await s.preview(p.id, p.version)).id);
  const result = await s.review.watch(turn, p, job, frames);
  const { id, round } = result.review;
  return { result, critique: (verdict: "pass" | "refine") => s.review.critique(id, turn, { round, verdict, notes }) };
}

async function setup() {
  const s = await studio();
  const empty = await s.createProject({ name: "证据覆盖" });
  const base = await s.importFile(empty.id, empty.version, await testClip(s.root));
  const split = await s.edit(base.id, base.version, [{ id: "timeline.razor", params: { frame: 23 } }], "切口", "pi");
  return { s, base, split, turn: turnFor(split) };
}

it("keeps an unfinished cut visible to the next Pi turn even across restart and fork", async () => {
  const { s, split } = await setup();
  await s.close();
  const next = await studio({ root: s.root });
  const p = await next.fork(split.id, split.version, "继续检查");
  const another = [{ id: "timeline.razor", params: { frame: 36 } }];
  await expect(next.edit(p.id, p.version, another, "忽略上次改动", "pi"))
    .rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  expect(next.project(p.id)).toEqual(p);
  expect((await watch(next, p, turnFor(p), [22, 23])).critique("pass").verdict).toBe("pass");
  expect((await next.edit(p.id, p.version, another, "下一段", "pi")).selfReview).toBe("watch");
});

it("uses the actual join as evidence, even when an unrelated frame is in a full-length preview", async () => {
  const { s, split, turn } = await setup();
  const distant = await watch(s, split, turn, [0, 2, 46]);
  expect(() => distant.critique("pass")).toThrow(/回看.*覆盖/);
  expect(s.project(split.id).selfReview).toBe("watch");
  const target = await watch(s, split, turn);
  expect(target.result.review.frames).toContain(23);
  expect(target.critique("pass").verdict).toBe("pass");
});

it("renders a local window with context on both sides of a join and keeps absolute evidence", async () => {
  const { s, split, turn } = await setup();
  const range = s.review.window(turn, split);
  expect(range).toEqual({ start: 10, end: 36 });
  const job = await s.waitForJob((await s.preview(split.id, split.version, range)).id);
  expect(job.result?.qa?.decodedFrames).toBe(26);
  const { review, remaining, sheet } = await s.review.watch(turn, split, job);
  expect(review.frames).toEqual(expect.arrayContaining([10, 22, 23, 35]));
  expect(sheet.relativeToFrame).toBe(10);
  expect(remaining).toEqual([]);
  expect(s.review.window(turn, split, [45, 47, 42, 45])).toEqual({ start: 30, end: 48 });
  expect(() => s.review.window(turn, split, [0, 48])).toThrow(/帧/);
  expect(() => s.review.window(turn, split, [])).toThrow(/帧/);
  expect(s.review.window(turn, split, [46, 4])).toBeUndefined();
});

it("keeps a failed verdict through getters, cursor changes and bin or marker-only batches", async () => {
  const { s, split, turn } = await setup();
  (await watch(s, split, turn, [22, 23])).critique("refine");
  await expect(s.edit(split.id, split.version, [{ id: "sequence.inspect" }], "查询", "pi"))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(s.project(split.id).version).toBe(split.version);
  let p = s.project(split.id);
  for (const command of [
    { id: "playhead.set", params: { frame: 10 } },
    { id: "markers.add", params: { target: "program", name: "复查", frame: 20 } },
    { id: "file.newColorMatte", params: { color: "#336699", seconds: 1 } },
  ]) {
    p = await s.edit(p.id, p.version, [command], "仅元数据", "pi");
    expect(p.selfReview).toEqual("refine");
  }
  const after = await watch(s, p, turn, [22, 23]);
  expect(() => after.critique("pass")).toThrow(/精修/);
  const changed = await s.edit(p.id, p.version, [{ id: "timeline.razor", params: { frame: 32 } }], "修订", "pi");
  expect(changed.selfReview).toBe("watch");
  const unrelated = await watch(s, changed, turn, [31, 32]);
  expect(() => unrelated.critique("pass")).toThrow(/回看.*覆盖/);
  expect(unrelated.result.remaining).toContainEqual({ start: 22, end: 24 });
  const revisited = await watch(s, changed, turn, [22, 23]);
  expect(revisited.critique("pass").verdict).toBe("pass");
});

it("requires evidence of each distinct affected region and accumulates sheets only within a turn", async () => {
  const { s, base, split } = await setup();
  const undone = await s.navigate(split.id, split.version, "undo");
  expect(undone.revision).toBe(base.revision);
  const edited = await s.edit(base.id, undone.version, [
    { id: "captions.newTrack" },
    { id: "captions.add", params: { text: "开头", seconds: .125, durationSeconds: .25 } },
    { id: "captions.add", params: { text: "收尾", seconds: 1.5, durationSeconds: .25 } },
  ], "字幕", "pi");
  const one = await watch(s, edited, turnFor(edited), [6]);
  expect(() => one.critique("pass")).toThrow(/回看.*覆盖/);
  const turn = turnFor(edited);
  const local = s.review.window(turn, edited);
  expect(local?.start).toBe(0);
  expect(local!.end).toBeLessThan(36);
  const tail = await watch(s, edited, turn, [38]);
  expect(() => tail.critique("pass")).toThrow(/回看.*覆盖/);
  expect(s.review.window(turn, edited)).toEqual(local);
  const head = await watch(s, edited, turn, [5]);
  expect(head.critique("pass").verdict).toBe("pass");
});
