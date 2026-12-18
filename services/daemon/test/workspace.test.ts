import { it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { connect, pair, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";
import { testClip } from "./media-fixture.js";

async function setup(steps: Parameters<typeof localModel>[0]) {
  const {options,requests} = await localModel(steps);
  const s = await studio({models:options});
  const p = await s.createProject({name:"工作区"});
  const root = await mkdtemp(join(tmpdir(),"ave-sources-"));
  onTestFinished(() => rm(root, {recursive:true,force:true}));
  await mkdir(join(s.root,"desktop"),{recursive:true});
  const config = join(s.root,"desktop","sources-"+p.id+".json");
  await writeFile(config, JSON.stringify({folders:[root]}));
  await mkdir(join(root,"素材"));
  const video = await testClip(join(root,"素材"));
  const ask = async (mode:"edit"|"plan") => {
    const turn = s.ask(p.id,s.project(p.id).version,{mode,text:"查看工作区里的视频"});
    return s.waitForTurn(turn.id);
  };
  return { s, p, root, config, video, ask, requests };
}
const key = "W1/素材/场景 A.mp4";
const media = (kind: string, extra = {}) => ({tool:"media_inspect",input:{kind,...extra}});

it("reads fresh local frames in plan mode, imports on demand and reuses an asset without duplicating it",async () => {
  const {s,p,root,ask,requests} = await setup([
    media("workspace"),media("frames",{asset:key,frames:[0,4]}),media("import",{asset:key}),
    media("save",{asset:"拒绝.txt",content:"x"}),"已看",
    media("import",{asset:key}),media("import",{asset:key}),
    media("save",{asset:"剪辑.txt",content:"第一版"}),media("save",{asset:"剪辑.txt",content:"第二版"}),
    {tool:"send_video",input:{action:"send",target:"source"}},"视频",
  ]);
  expect((await ask("plan")).status).toBe("succeeded");
  expect(JSON.stringify(requests[1])).toContain(key);
  expect(JSON.stringify(requests[2])).toContain("data:image/jpeg");
  expect(JSON.stringify(requests)).not.toContain(root);
  expect(s.project(p.id).version).toBe(p.version);
  expect(await readdir(root)).not.toContain("拒绝.txt");
  await s.fork(p.id,p.version,"第二个会话",undefined,true);
  expect((await ask("edit")).status).toBe("succeeded");
  const project = s.project(p.id);
  expect(project.assets).toHaveLength(1);
  expect(project.timeline.frames).toBe(0);
  expect(await readFile(join(root,"剪辑.txt"),"utf8")).toBe("第一版");
  expect(s.conversation(p.id,project.activeBranch).messages.some(m=>m.sourceVideo?.asset===project.assets[0].id)).toBe(true);
});

it("rejects traversal, symlinks and disconnected grants",async () => {
  const {s,p,root,video,config} = await setup([]);
  if (process.platform !== "win32") await symlink(video,join(root,"alias.mp4"));
  const w = (await s.workspace(p.id))!;
  expect((await w.list()).files).toEqual([key]);
  for (const path of ["W1/alias.mp4","W1/../素材/场景 A.mp4",video,"W2/素材/场景 A.mp4"])
    await expect(w.source(path)).rejects.toThrow();
  await writeFile(config,JSON.stringify({folders:[]}));
  await expect(w.source(key)).rejects.toThrow();
  await expect(w.writeText("new.txt","bad")).rejects.toThrow();
});

it("publishes a QA-checked approved export in the bound folder and leaves the original untouched",async () => {
  const {s,p,root,video,ask} = await setup([
    media("import",{asset:key,place:true}),
    {tool:"filmcraft_run",input:{commands:[{id:"file.exportMedia",params:{format:"h264",range:{start:1,end:12}}}]}},
    "已导出",
  ]);
  const original = await readFile(video);
  const off = s.subscribe(event => {
    if (event.kind !== "job" || event.status !== "waiting") return;
    const job = s.job(event.ref!);
    setImmediate(() => s.approve(job.id,job.approval!.digest,true));
  });
  const result = await ask("edit");
  off();
  expect(result.status).toBe("succeeded");
  expect(s.jobs(p.id).some(j=>j.input.kind==="export" && j.result?.qa?.decodedFrames===11)).toBe(true);
  expect((await readdir(root)).some(name=>/^AVE-v.*\.mp4$/.test(name))).toBe(true);
  expect((await readFile(video)).equals(original)).toBe(true);
});

it("lets a paired operator direct workspace tools while keeping viewers read-only", async () => {
  const { s, p, root, requests } = await setup([
    media("workspace"), media("frames", { asset: key, frames: [0] }),
    media("save", { asset: "手机反馈.txt", content: "调整片头" }), "完成",
  ]);
  const transport = {
    random: (n: number) => randomBytes(n),
    socket: (url: string) => new WebSocket(url) as unknown as Socket,
  };
  const server = await listen(s);
  const owner = await connect(server.owner, transport);
  const viewer = await pair(await owner.call("device.invite", { role: "viewer" }), "审片", transport);
  const operator = await pair(await owner.call("device.invite", { role: "operator" }), "操作员", transport);
  onTestFinished(async () => { operator.close(); viewer.close(); owner.close(); await server.close(); });
  const params = { project: p.id, version: p.version, prompt: { mode: "edit" as const, text: "检查素材" } };
  await expect(viewer.call("chat.ask", params)).rejects.toMatchObject({code:"PERMISSION_DENIED"});
  // Hold a real tool call open while the phone sends frame feedback.
  const workspace = (await s.workspace(p.id))!;
  const list = workspace.list.bind(workspace);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(s, "workspace").mockResolvedValueOnce(workspace);
  vi.spyOn(workspace, "list").mockImplementationOnce(async offset => {
    started.resolve();
    await resume.promise;
    return list(offset);
  });
  const turn = await operator.call("chat.ask", params);
  const text = "[00:00:01:00 · 第 24 帧] 调亮";
  try {
    await started.promise;
    await expect(operator.call("chat.steer", { turn: turn.id, text })).resolves.toMatchObject({text});
  } finally { resume.resolve(); }
  await expect(viewer.call("chat.steer", { turn: turn.id, text: "修改" })).rejects.toMatchObject({code:"PERMISSION_DENIED"});
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[1])).toContain(key);
  expect(JSON.stringify(requests)).toContain(text);
  expect(JSON.stringify(requests[2])).toContain("data:image/jpeg");
  expect(await readFile(join(root,"手机反馈.txt"),"utf8")).toBe("调整片头");
});
