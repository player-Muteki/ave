import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

const razor = (frame: number) => [{ id: "timeline.razor", params: { frame } }];

it("keeps drafts across restarts and branches, and merges frozen parents without advancing either", async () => {
  let s = await studio();
  const empty = await s.createProject({ name: "版本" });
  const id = empty.id;
  const file = await testClip(s.root);
  const first = await s.importFile(id, 1, file);
  const other = join(s.root, "B.mp4");
  await copyFile(file, other);
  let p = await s.importFile(id, first.version, other, false);
  const [a,b] = s.versions(id).nodes;
  expect(a.id).toBe(first.revision);
  expect(b.parents).toEqual([]);
  p = await s.edit(id, p.version, razor(12));
  const draft = p.revision;
  p = await s.checkoutVersion(id, p.version, [b.id]);
  p = await s.edit(id, p.version, razor(18));
  const secondDraft = p.revision;
  expect(s.versions(id).nodes).toHaveLength(2);
  await s.close();
  s = await studio({ root: s.root });
  p = await s.checkoutVersion(id, p.version, [a.id]);
  expect(p.revision).toBe(draft);
  p = await s.edit(id, p.version, razor(24));
  p = await s.commitVersion(id, p.version, "第一版");
  const edited = p.revision;
  expect(s.versions(id).nodes[2]).toMatchObject({ parents:[a.id], number:2, series:a.id });
  expect((await s.commitVersion(id,p.version)).version).toBe(p.version);
  p = await s.fork(id,p.version,"分开",a.id,true);
  p = await s.checkoutVersion(id,p.version,[b.id]);
  expect(p.revision).toBe(b.id);
  p = await s.switchBranch(id,p.version,first.activeBranch);
  p = await s.checkoutVersion(id,p.version,[b.id]);
  expect(p.revision).toBe(secondDraft);
  p = await s.checkoutVersion(id,p.version,[edited,b.id]);
  expect(p.timeline.frames).toBe(96);
  expect(s.versions(id).nodes).toHaveLength(3);
  p = await s.commitVersion(id,p.version);
  expect(s.versions(id).nodes[3]).toMatchObject({ parents:[edited,b.id], number:1, kind:"merge" });
  p = await s.checkoutVersion(id,p.version,[a.id]);
  expect(p.revision).toBe(a.id);
  const foreign = await s.createProject({name:"其他"});
  await expect(s.checkoutVersion(foreign.id,1,[a.id])).rejects.toThrow();
  await expect(s.commitVersion(id,p.version-1)).rejects.toThrow();
}, 60000);

it("indexes granted workspace videos without selecting them or reimporting AVE outputs", async () => {
  const s = await studio();
  const {id} = await s.createProject({name:"文件夹"});
  const folder = await mkdtemp(join(tmpdir(),"ave-video-"));
  onTestFinished(() => rm(folder,{recursive:true,force:true}));
  await mkdir(join(s.root,"desktop"),{recursive:true});
  await writeFile(join(s.root,"desktop","sources-"+id+".json"),JSON.stringify({folders:[folder]}));
  const file = await testClip(folder);
  await vi.waitFor(() => expect(s.versions(id).nodes).toHaveLength(1), { timeout: 15000, interval: 200 });
  await copyFile(file, join(folder,"另一段.mp4"));
  await s.syncVersions(id);
  expect(s.versions(id).nodes).toHaveLength(2);
  expect(s.project(id).version).toBe(1);
  const p = await s.checkoutVersion(id,1,[s.versions(id).nodes[0].id]);
  const job = s.exportFilm(id,p.version,{format:"h264"});
  s.approve(job.id,job.approval!.digest,true);
  await (await s.workspace(id))!.save(await s.waitForJob(job.id));
  expect(await s.syncVersions(id)).toEqual({added:0,incomplete:false});
  expect(s.versions(id).nodes).toHaveLength(2);
}, 60000);

it("requires the current user request for an AI checkpoint and allows switching inside a turn", async () => {
  const { localModel } = await import("./pi-fixture.js");
  const first = await studio();
  const { id } = await first.createProject({name:"工具"});
  const root = await first.importFile(id,1,await testClip(first.root));
  const draft = await first.edit(id,root.version,razor(24));
  await first.close();
  const commit = { tool:"filmcraft_run", input:{versionAction:"commit",saveRequest:"暂存这个版本"} };
  const model = await localModel([
    commit,"已保留草稿。",commit,"没有暂存。",
    {tool:"filmcraft_inspect",input:{kind:"versions"}},commit,
    {tool:"filmcraft_run",input:{versionAction:"checkout",nodes:[root.revision]}},"已切回原片。",
  ]);
  const s = await studio({root:first.root,models:model.options});
  const ask = async (text:string) => {
    const turn = s.ask(id,s.project(id).version,{text,mode:"edit"});
    await s.waitForTurn(turn.id);
  };
  await ask("先看一下");
  await ask("不要暂存这个版本");
  expect(s.versions(id).nodes).toHaveLength(1);
  await ask("暂存这个版本，然后回到原片");
  expect(s.versions(id).nodes[1]).toMatchObject({id:draft.revision,parents:[root.revision]});
  expect(s.project(id).revision).toBe(root.revision);
}, 60000);

it("migrates an old project once, retaining the old head and restoring separate bin originals", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const s = await studio();
  const {id} = await s.createProject({name:"迁移"});
  const file = await testClip(s.root);
  const a = await s.importFile(id,1,file);
  const second = join(s.root,"B.mp4");
  await copyFile(file,second);
  const before = await s.importFile(id,a.version,second,false);
  const detached = s.versions(id).nodes[1].id;
  await s.close();
  const db = new DatabaseSync(join(s.root,"ave.sqlite"));
  db.exec("DROP TABLE video_nodes; DROP TABLE video_bases; DROP TABLE video_drafts; DROP TABLE video_files; DROP TABLE video_backfill");
  db.prepare("DELETE FROM revisions WHERE id=?").run(detached);
  db.close();
  const restored = await studio({root:s.root});
  expect(restored.project(id)).toEqual(before);
  const nodes = restored.versions(id).nodes;
  expect(nodes.filter(n => n.kind === "original").map(n => n.label)).toEqual(["场景 A.mp4","B.mp4"]);
  await restored.close();
  const again = await studio({root:s.root});
  expect(again.versions(id).nodes).toEqual(nodes);
});

it("keeps both parents for deferred placement from the media bin and rolls it back on undo", async () => {
  const s = await studio();
  const {id} = await s.createProject({name:"素材箱"});
  const file = await testClip(s.root);
  const a = await s.importFile(id,1,file);
  const second = join(s.root,"B.mp4");
  await copyFile(file,second);
  const bin = await s.importFile(id,a.version,second,false);
  const p = await s.edit(id,bin.version,[{ id:"timeline.place",params:{
    item:bin.assets[1].item,frame:48,track:"V1",
  }}]);
  const roots = s.versions(id).nodes.map(n => n.id);
  expect(s.versions(id).parents).toEqual(roots);
  const undo = await s.navigate(id,p.version,"undo");
  expect(s.versions(id).parents).toEqual([a.revision]);
  const redo = await s.navigate(id,undo.version,"redo");
  await s.commitVersion(id,redo.version);
  expect(s.versions(id).nodes.at(-1)?.parents).toEqual(roots);
});

it("publishes a real panel grade on the source series and retains its document for AI and restart", async () => {
  const s = await studio();
  const { id: project } = await s.createProject({ name: "面板" });
  const p = await s.importFile(project, 1, await testClip(s.root));
  const ref = { project, branch: p.activeBranch, source: { revision: p.revision, asset: p.assets[0].id } };
  const panel = s.panel.read(ref);
  const document = JSON.stringify({ duration: 2, parts: [[0,2,{ contrast:167 }]] });
  const args = { ...ref, document, expected:null, parent:panel.base, version:p.version, label:"对比度" };
  s.panel.draft(args);
  expect(s.panel.read(ref).draft).toBe(document);
  expect(s.versions(project).nodes).toHaveLength(1);
  const result = await s.capture(args);
  expect(result.node).toMatchObject({number:2, parents:[p.revision],series:p.revision});
  expect(result.project.timeline.frames).toBe(p.timeline.frames);
  expect(result.project.assets[0].id).toBe(ref.source.asset);
  expect(result.project.assets.at(-1)?.source.sha256).not.toBe(p.assets[0].source.sha256);
  await expect(s.capture(args)).rejects.toThrow();
  await s.close();
  const next = await studio({ root:s.root });
  expect(next.panel.read(ref)).toMatchObject({draft:null,latest:result.node.id,history:[{number:2,document}]});
  const ai = await next.edit(project,result.project.version,razor(24),"AI 剪辑","pi");
  expect(ai.timeline.tracks.find(t => t.kind === "video" && t.clips.length)?.clips).toHaveLength(2);
  expect(next.versions(project).parents).toEqual([result.node.id]);
});
