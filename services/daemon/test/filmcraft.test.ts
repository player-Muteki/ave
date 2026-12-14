import { it, expect } from "vitest";
import { localModel } from "./pi-fixture.js";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { sourceAt } from "@ave/client-sdk";
import type { FilmCommand } from "@ave/contracts";

const base = [
  { id: "file.newColorMatte", params: { color: "#338844", seconds: 3 } },
  { id: "timeline.place", params: { item: 8, frame: 0 } },
];
const select = [
  { id: "playhead.set", params: { frame: 13 } },
  { id: "timeline.select", params: { clips: [9], add: false, linked: false, toggle: false } },
];
const points = [[20, 30], [60, 90], [230, 70]];
const mask = { id: "masks.add", params: { clip: 9, shape: "polygon", path: points } };
const inspect: FilmCommand[] = [{ id: "project.inspect" }, { id: "masks.list", params: { clip: 9 } },
  { id: "captions.list" }, { id: "sequence.inspect" }];

it("roundtrips geometric mask paths, captions, markers, transitions and the editing cursor", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "审片标记", width: 320, height: 180, fps: 24 });
  const setup = await s.edit(p.id, p.version, [...base, ...select]);
  expect(setup.cursor).toEqual({ frame: 13, selection: [9] });
  const edit = await s.edit(p.id, setup.version, [mask, { id: "captions.newTrack" },
    { id: "captions.add", params: { text: "早安，城市。", seconds: .5, durationSeconds: 1 } },
    { id: "sequence.applyVideoTransition", params: { clip: 9, effect: "cross_dissolve", edge: "in", frames: 5 } },
    { id: "markers.add", params: { target: "program", name: "证据", frame: 12, durationFrames: 4 } }, ...select,
  ]);
  expect(edit.changes).toEqual(expect.arrayContaining([
    { type: "add", name: "早安，城市。", track: "字幕 C1", start: 12, end: 36 },
    { type: "add", name: "证据", track: "标记", start: 12, end: 16 },
    { type: "add", name: "cross_dissolve", track: "转场 Video 1", start: 0, end: 5 },
    expect.objectContaining({ type: "modify", start: 0, end: 72 }),
  ]));
  const cursor = await s.inspect(p.id, edit.version, inspect);
  expect(cursor[1].result).toMatchObject({ masks: [{ path: { vertices: points.map(p => ({ p })) } }] });
  expect(cursor[3].result).toMatchObject({ selection: [9], playhead: 137592000000 });
  expect(JSON.stringify(cursor)).not.toContain(s.root);
  expect(s.project(p.id)).toEqual(edit);
  const revised = await s.edit(p.id, edit.version, [
    { id: "captions.setText", params: { caption: 11, text: "早安" } },
    { id: "masks.set", params: { clip: 9, mask: 0, path: { vertices: [{ p: [1, 2] }, { p: [5, 5] }, { p: [8, 9] }] } } },
  ]);
  expect(revised.changes).toContainEqual({ type: "modify", name: "早安", track: "字幕 C1", start: 12, end: 36 });
  expect(revised.changes).toContainEqual(expect.objectContaining({ type: "modify", track: "Video 1", start: 0, end: 72 }));
  expect((await s.navigate(p.id, revised.version, "undo")).cursor).toEqual(edit.cursor);
});

it("reflects deleted, copied and subclip bin items in preview, cut checkout and undo", async () => {
  const s = await studio();
  const created = await s.createProject({ name: "素材箱" });
  const p = await s.importFile(created.id, created.version, await testClip(s.root), false);
  const asset = p.assets[0];
  const duplicated = await s.edit(p.id, p.version, [
    { id: "project.select", params: { items: [asset.item] } }, { id: "edit.duplicate" },
  ]);
  expect(duplicated.assets).toMatchObject([{ id: asset.id, item: 8, aliases: [9] }]);
  const checkout = await s.enterCut(p.id, duplicated.version, "web");
  expect(checkout.media).toMatchObject([{ item: 8, aliases: [9] }]);
  await s.discardCut(p.id, checkout.id);
  const reduced = await s.edit(p.id, duplicated.version, [{ id: "project.delete", params: { items: [8] } }]);
  expect(reduced.assets).toMatchObject([{ id: asset.id, item: 9 }]);
  const deleted = await s.edit(p.id, reduced.version, [{ id: "edit.removeUnused" }]);
  expect(deleted.assets).toEqual([]);
  const clean = await s.enterCut(p.id, deleted.version, "web");
  expect(clean.media).toEqual([]);
  await s.discardCut(p.id, clean.id);
  const restored = await s.navigate(p.id, deleted.version, "undo");
  expect(restored.assets).toEqual(reduced.assets);
  const sub = await s.edit(p.id, restored.version, [
    { id: "clip.makeSubclip", params: { item: 9, name: "节选", startFrame: 7, endFrame: 36 } },
    { id: "timeline.place", params: { item: 10, frame: 0, track: "V1", matchSequence: true } },
  ]);
  expect(sourceAt(sub, 0)?.asset.id).toBe(asset.id);
  expect(sourceAt(sub, 0)?.seconds).toBeCloseTo(7 * 1001 / 24000, 6);
  const preview = await s.preview(p.id, sub.version);
  expect((await s.waitForJob(preview.id)).status).toBe("succeeded");
});

it("restricts command inspection to approved getters and paths to real mask geometry", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "文件边界" });
  for (const command of [
    { id: "masks.add", params: { path: "file.fcproj" } },
    { id: "masks.add", params: { path: { vertices: [{ p: ["outside", 1] }] } } },
    { id: "masks.add", params: { path: points, extra: { path: "fake" } } },
    { id: "file.open", params: { path: "secret" } },
    { id: "file.exportMedia" }, { id: "export.quick" },
    { id: "graphics.template.thumbnail", params: { template: "tmp/../../file" } },
  ]) await expect(s.edit(p.id, p.version, [command])).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(s.inspect(p.id, p.version, base)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(s.project(p.id)).toEqual(p);
});

it("lets Pi ask FilmCraft for concrete values in plan mode without saving another revision", async () => {
  const { requests, options } = await localModel([
    { tool: "filmcraft_inspect", input: { kind: "query", commands: inspect } }, "已读取蒙版。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "读数", width: 320, height: 180 });
  const project = await s.edit(p.id, p.version, [...base, mask]);
  const t = s.ask(p.id, project.version, { mode: "plan", text: "观察已有蒙版" });
  expect((await s.waitForTurn(t.id)).status).toBe("succeeded");
  const answer = requests[1].messages.filter((m: { role: string }) => m.role === "tool");
  expect(JSON.stringify(answer)).toContain("vertices");
  expect(JSON.stringify(answer)).not.toContain(s.root);
  expect(s.project(p.id)).toEqual(project);
});
