import { expect, it } from "vitest";
import { studio } from "./fixture.js";

it("creates a FilmCraft sequence, rejects a second daemon and reopens the same revision", async () => {
  const service = await studio();
  const project = await service.createProject({ name: "第一场", width: 640, height: 360, fps: 25 });
  expect(project.timeline).toMatchObject({ width: 640, height: 360, fps: { num: 25, den: 1 }, frames: 0 });
  expect(project.timeline.tracks.length).toBeGreaterThan(1);
  await expect(studio({ root: service.root })).rejects.toMatchObject({ code: "WORKER_BUSY" });
  await service.close();
  const reopened = await studio({ root: service.root });
  expect(reopened.project(project.id)).toEqual(project);
  expect(reopened.listProjects()).toMatchObject([{ id: project.id, name: "第一场" }]);
});

it("commits one real FilmCraft batch per Undo and never publishes a failed or stale batch", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "预告片", width: 320, height: 180 });
  expect((await s.commands()).length).toBeGreaterThan(650);
  const commands = [
    { id: "file.newColorMatte", params: { color: "#e04030", seconds: 2 } },
    { id: "timeline.place", params: { item: 8, seconds: 0 } },
    { id: "timeline.razor", params: { frame: 12 } },
  ];
  const edit = await s.edit(p.id, p.version, commands, "添加色板并切开");
  expect(edit.timeline.tracks[0].clips.map(c => [c.start, c.end])).toEqual([[0, 12], [12, 48]]);
  expect(edit.changes.map(c => c.type)).toEqual(["add", "add"]);
  expect(edit.timeline.tracks[0].clips[1]).toMatchObject({
    sourceIn: 127008000000, sourceOut: 508032000000, speed: 1, reverse: false,
  });
  await expect(s.edit(p.id, p.version, commands)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  await expect(s.edit(p.id, edit.version, [
    { id: "sequence.addTracks" }, { id: "timeline.place", params: { item: 9999, seconds: 0 } },
  ])).rejects.toMatchObject({ code: "WORKER_FAILED" });
  expect(s.project(p.id)).toEqual(edit);
  const before = await s.navigate(p.id, edit.version, "undo");
  expect(before.revision).toBe(p.revision);
  expect(before.timeline.frames).toBe(0);
  expect(before.canRedo).toBe(true);
  const after = await s.navigate(p.id, before.version, "redo");
  expect(after.revision).toBe(edit.revision);
  expect(after.version).toBeGreaterThan(edit.version);
});

it("isolates branch edits and serializes competing writers at the revision boundary", async () => {
  const s = await studio();
  const initial = await s.createProject({ name: "A/B" });
  const b = await s.fork(initial.id, initial.version, "尝试 B");
  expect(b.revision).toBe(initial.revision);
  const add = [{ id: "sequence.addTracks", params: { video: 1 } }];
  const results = await Promise.allSettled([s.edit(b.id, b.version, add), s.edit(b.id, b.version, add)]);
  expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
  expect(results[1]).toMatchObject({ reason: { code: "REVISION_CONFLICT" } });
  const edited = s.project(b.id);
  expect(edited.timeline.tracks.length).toBe(b.timeline.tracks.length + 1);
  const a = await s.switchBranch(b.id, edited.version, initial.activeBranch);
  expect(a.revision).toBe(initial.revision);
  expect((await s.switchBranch(a.id, a.version, b.activeBranch)).revision).toBe(edited.revision);
});

it("archives a chat without removing the last project revision or allowing stale changes", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "批注" });
  const fork = await s.fork(p.id, p.version, "视频", undefined, true);
  await expect(s.archiveBranch(p.id, p.version, fork.activeBranch)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  const main = await s.archiveBranch(p.id, fork.version, fork.activeBranch);
  expect(main.activeBranch).toBe(p.activeBranch);
  expect(main.branches).toHaveLength(1);
  const fresh = await s.archiveBranch(p.id, main.version, main.activeBranch);
  expect(fresh.branches).toHaveLength(1);
  expect(fresh.activeBranch).not.toBe(main.activeBranch);
  expect(fresh.revision).toBe(p.revision);
  await expect(s.switchBranch(p.id, fresh.version, fork.activeBranch)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
