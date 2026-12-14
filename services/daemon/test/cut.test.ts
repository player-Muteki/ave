import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { binaries, run } from "../src/process.js";

it("checks out a portable project, commits a real FilmCraft save and shares one undo history", async () => {
  const s = await studio();
  const raw = await testClip(s.root);
  const first = await s.createProject({ name: "接力" });
  const p = await s.importFile(first.id, 1, raw);
  const cut = await s.enterCut(p.id, p.version, "web");
  const file = await s.cut.document(cut.id);
  const data = await readFile(file);
  expect(data.toString()).not.toContain(s.root);
  const asset = p.assets[0];
  expect(cut.media[0].source).toEqual(asset.source);
  const name = cut.media[0].file;
  const path = "../files/" + name;
  expect(JSON.parse(data.toString()).project.items[asset.item].kind.Media.media.File.path).toBe(path);
  await expect(s.edit(p.id, p.version, [{ id: "timeline.razor", params: { frame: 24 } }]))
    .rejects.toMatchObject({ code: "WORKER_BUSY" });
  await expect(s.enterCut(p.id, p.version, "web")).rejects.toMatchObject({ code: "WORKER_BUSY" });

  const root = join(s.root, "browser");
  const dir = join(root, "projects");
  await mkdir(dir, { recursive: true });
  await mkdir(join(root, "files"));
  await copyFile(raw, join(root, "files", name));
  await writeFile(join(dir, "film.fcproj"), data);
  const saved = join(dir, "saved.fcproj");
  const batch = [
    { id: "timeline.razor", params: { frame: 24 } },
    { id: "media.relink", params: { item: asset.item, path, relinkOthers: false, force: true } },
    { id: "project.select", params: { items: [asset.item] } },
    { id: "edit.duplicate" },
    { id: "playhead.set", params: { frame: 26 } },
  ];
  await run(binaries.filmcraft, ["--compact", "--project", "film.fcproj", "--save-as", saved, "run", "-"], {
    cwd: dir, env: { HOME: root }, input: batch.map(c => JSON.stringify(c)).join("\n") + "\n",
  });
  const bytes = await readFile(saved);
  const cursor = { frame: 26, selection: [p.timeline.tracks[0].clips[0].id] };
  const save = { project: p.id, version: p.version, lease: cut.id, cursor, leave: true };
  await expect(s.saveCut(save, Buffer.from(bytes.toString().replace(path, "/tmp/unrelated.mp4"))))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(s.project(p.id)).toEqual(p);
  expect(await s.currentCut()).toEqual(cut);
  const saving = s.saveCut({ ...save, leave: false }, bytes);
  // Renderer reconnection can arrive while the previous window is saving.
  const reattaching = s.currentCut();
  const after = await saving;
  const resumed = await reattaching;
  expect(resumed).toMatchObject({
    id: cut.id, cursor, version: after.version, revision: after.revision,
    media: [{ item: asset.item, aliases: after.assets[0].aliases }],
  });
  expect(await readFile(s.cut.document(resumed!.id))).toEqual(bytes);
  await expect(s.enterCut(p.id, after.version, "web")).rejects.toMatchObject({ code: "WORKER_BUSY" });
  const moved = { frame: 32, selection: cursor.selection };
  const repeated = await s.saveCut({ ...save, version: after.version, cursor: moved, leave: false }, bytes);
  expect(repeated).toMatchObject({ version: after.version, revision: after.revision, cursor: moved });
  expect(await s.currentCut()).toMatchObject({ version: after.version, revision: after.revision, cursor: moved });
  const closed = await s.saveCut({ ...save, version: after.version });
  expect(closed.revision).toBe(after.revision);
  expect(await s.currentCut()).toBeNull();
  expect(after.timeline.tracks[0].clips).toHaveLength(2);
  expect(after.assets).toHaveLength(1);
  expect(after.assets[0].aliases).toHaveLength(1);
  const next = await s.enterCut(p.id, after.version, "web");
  expect(next.media).toMatchObject([{ item: asset.item, aliases: after.assets[0].aliases }]);
  await s.discardCut(p.id, next.id);
  expect(after.cursor).toEqual(cursor);
  expect(after.version).toBe(p.version + 1);
  await expect(s.saveCut(save, bytes)).rejects.toThrow();
  const rendered = await s.preview(p.id, after.version);
  expect((await s.waitForJob(rendered.id)).status).toBe("succeeded");
  expect((await s.navigate(p.id, after.version, "undo")).revision).toBe(p.revision);
});

it("preserves cursor without creating a new undo step if the document was not edited", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "检查" });
  expect(await s.currentCut()).toBeNull();
  const entering = s.enterCut(p.id, p.version, "web");
  const current = s.currentCut();
  const checkout = await entering;
  expect(await current).toEqual(checkout);
  const result = await s.saveCut({ project: p.id, version: p.version, lease: checkout.id, cursor: p.cursor, leave: true });
  expect(result.revision).toBe(p.revision);
  expect(result.version).toBe(p.version);
  await s.enterCut(p.id, p.version, "web");
});
