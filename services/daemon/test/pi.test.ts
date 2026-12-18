import { expect, it } from "vitest";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testClip } from "./media-fixture.js";
import { EditorError } from "@ave/contracts";

it("exposes an isolated workspace and two readable, immutable skills without publishing host directories", async () => {
  const { options, requests } = await localModel([
    { tool: "read", input: { path: "/skills/story-cut/SKILL.md" } },
    { tool: "read", input: { path: "/skills/shot-review/SKILL.md" } },
    { tool: "write", input: { path: "/skills/story-cut/SKILL.md", content: "forbidden" } },
    { tool: "write", input: { path: "/work/cuts.txt", content: "24 48 72" } },
    { tool: "read", input: { path: "cuts.txt" } },
    "已检查剪辑流程。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "剪辑流程" });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "读剪辑技能并检查便签" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(requests).toHaveLength(6);
  const tools = s.conversation(p.id, p.activeBranch).messages.filter(m => m.kind === "tool");
  expect(tools[3].trace?.parameters).toContain("/work/cuts.txt");
  expect(tools[3].trace?.parameters).not.toContain("24 48 72");
  expect(tools.map(m => m.status)).toEqual(["succeeded", "succeeded", "failed", "succeeded", "succeeded"]);
  const first = JSON.stringify(requests[0]);
  for (const path of ["/skills/story-cut/SKILL.md", "/skills/shot-review/SKILL.md", "/work"])
    expect(first.includes(path), path).toBe(true);
  const actual = JSON.stringify(requests.at(-1));
  for (const text of ["叙事、对白与混音", "镜头级剪辑与回看", "禁止访问原片", "24 48 72"])
    expect(actual.includes(text), text).toBe(true);
  for (const host of [s.root, process.cwd(), "node_modules/@earendil-works", "services/daemon/skills/"])
    expect(JSON.stringify(requests).replaceAll("\\", "/").includes(host.replaceAll("\\", "/"))).toBe(false);
});

it("lets Pi request a standalone linked file only after rejecting host paths and mixed export batches", async () => {
  const handoff = { id: "file.exportInterchange", params: { format: "otio" } };
  const { options, requests } = await localModel([
    { tool: "filmcraft_run", input: { commands: [{ id: handoff.id, params: { ...handoff.params, path: "/tmp/film.otio" } }] } },
    { tool: "filmcraft_run", input: { commands: [{ id: "markers.add", params: { target: "program" } }, handoff] } },
    { tool: "filmcraft_run", input: { commands: [handoff] } },
    "时间线已导出，接收端需重连素材。",
  ]);
  const s = await studio({ models: options });
  const first = await s.createProject({ name: "时间线交换" });
  const p = await s.importFile(first.id, first.version, await testClip(s.root));
  const approvals: string[] = [];
  const off = s.subscribe(event => {
    if (event.kind !== "job" || event.status !== "waiting") return;
    const job = s.job(event.ref!);
    approvals.push(job.approval!.summary);
    setImmediate(() => s.approve(job.id, job.approval!.digest, true));
  });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "导出 OTIO 时间线" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  off();
  expect(requests).toHaveLength(4);
  expect(approvals).toEqual([expect.stringMatching(/OTIO.*不含素材/)]);
  const documents = s.jobs(p.id).filter(job => job.input.kind === "document");
  expect(documents).toHaveLength(1);
  expect(documents[0]).toMatchObject({ input: { command: handoff }, result: { document: { format: "otio" } } });
  expect(JSON.stringify(requests).includes(s.root)).toBe(false);
  expect(s.project(p.id).revision).toBe(p.revision);
});

it("requires approval for an exact Pi frame export and rejects host file parameters", async () => {
  const capture = (params: Record<string, unknown>) => ({
    tool: "filmcraft_run", input: { commands: [{ id: "file.exportFrame", params }] },
  });
  const { options, requests } = await localModel([
    capture({ frame: 14, path: "/tmp/forbidden.png" }), capture({ frame: 14, depth: 16 }), "已交付。",
  ]);
  const s = await studio({ models: options });
  const first = await s.createProject({ name: "单帧" });
  const p = await s.importFile(first.id, first.version, await testClip(s.root));
  const approvals: string[] = [];
  const off = s.subscribe(event => {
    if (event.kind !== "job" || event.status !== "waiting") return;
    const job = s.job(event.ref!);
    approvals.push(job.approval!.summary);
    setImmediate(() => s.approve(job.id, job.approval!.digest, true));
  });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "导出第十四帧" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  off();
  expect(approvals).toHaveLength(1);
  expect(approvals[0]).toContain("第 14 帧");
  const exports = s.jobs(p.id).filter(j => j.input.kind === "export");
  expect(exports).toHaveLength(1);
  expect(exports[0].result?.qa?.still).toEqual({ frame: 14, depth: 16 });
  expect(requests).toHaveLength(3);
  expect(s.project(p.id).revision).toBe(p.revision);
});

it("honors the workstation default across restart instead of transferring prompts to a different model", async () => {
  const { options, requests } = await localModel(["由当前工作站处理。"]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "服务商边界" });
  expect((await s.models.catalog()).preferred).toBeNull();
  const id = "ave-local/fixture";
  expect((await s.models.prefer(id)).preferred).toBe(id);
  await expect(s.models.prefer("unconfigured/model")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  expect((await s.models.catalog()).preferred).toBe(id);
  await s.close();

  const next = await studio({ root: s.root, models: { ...options, local: { ...options.local, id: "other" } } });
  const auto = { mode: "plan" as const, text: "检查第一段" };
  const turn = next.ask(p.id, p.version, auto);
  expect((await next.waitForTurn(turn.id)).status).toBe("failed");
  expect(requests).toHaveLength(0);
  expect((await next.models.catalog()).preferred).toBe(id);
  expect((await next.models.resolve("ave-local/other")).model.id).toBe("other");
  expect((await next.models.prefer(null)).preferred).toBeNull();
  const retry = next.ask(p.id, p.version, auto);
  expect((await next.waitForTurn(retry.id)).status).toBe("succeeded");
  expect(requests).toHaveLength(1);
});

it("keeps a loopback model usable without unlocking or replacing a missing system vault", async () => {
  const { options, requests } = await localModel(["只调用本机。"]);
  const locked = async (): Promise<never> => { throw new EditorError("CAPABILITY_UNAVAILABLE", "系统凭据库不可用"); };
  const s = await studio({ models: {
    ...options, credentials: { list: locked, read: locked, modify: locked, delete: locked },
  } });
  const p = await s.createProject({ name: "仅本机" });
  const catalog = await s.models.catalog();
  expect(catalog.models.map(m => m.provider)).toEqual(["ave-local"]);
  const turn = s.ask(p.id, p.version, { mode: "plan", text: "本机测试" });
  expect((await s.waitForTurn(turn.id)).status).toEqual("succeeded");
  expect(requests.length).toBe(1);
  await expect(s.models.setKey("openai", "intentionally-invalid")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
});

it("drives a real Pi 1.10 SSE session, blocks edits in plan mode and forks the conversation", async () => {
  const { requests, options } = await localModel([
    { tool: "filmcraft_run", input: { commands: [{ id: "sequence.addTracks" }] } },
    "保留主线，建议增加一轨。", "已在分支继续。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "第一集" });
  const turn = s.ask(p.id, p.version, { mode: "plan", text: "请分析主线。" });
  const result = await s.waitForTurn(turn.id);
  expect(result).toMatchObject({ status: "succeeded" });
  expect(requests[0].tools.map(t => t.function.name).sort()).toEqual([
    "bash", "edit", "filmcraft_inspect", "filmcraft_run", "media_inspect", "pixelweave", "python_execute", "read", "send_video", "vision_gen", "write",
  ]);
  expect(JSON.stringify(requests[1].messages)).toContain("只出方案");
  expect(s.project(p.id).version).toBe(p.version);
  expect(s.conversation(p.id, p.activeBranch).messages.at(-1)?.text).toBe("保留主线，建议增加一轨。");
  const fork = await s.fork(p.id, p.version, "备选方案");
  const next = s.ask(p.id, fork.version, { mode: "plan", text: "在分支继续" });
  expect((await s.waitForTurn(next.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[2].messages)).toContain("保留主线，建议增加一轨。");
  expect(s.conversation(p.id, p.activeBranch).messages.at(-1)?.text).toBe("保留主线，建议增加一轨。");
});

it("exposes the WIP PixelWeave capability in plans without accepting mutations or creating work", async () => {
  const mutate = { tool: "pixelweave", input: { operation: "render" } };
  const { requests, options } = await localModel([
    { tool: "pixelweave", input: { operation: "capabilities" } }, mutate, "目前不可用。",
    mutate, "保留当前工程。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "适配层" });
  const plan = s.ask(p.id, p.version, { mode: "plan", text: "仅检查适配能力" });
  expect((await s.waitForTurn(plan.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[1].messages.at(-1))).toContain("PixelWeave 接口尚未稳定");
  expect(JSON.stringify(requests[2].messages.at(-1))).toContain("只出方案");
  const edit = s.ask(p.id, p.version, { mode: "edit", text: "尝试处理" });
  expect((await s.waitForTurn(edit.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[4].messages.at(-1))).toContain("PixelWeave 暂不支持此操作");
  expect(s.jobs(p.id)).toHaveLength(0);
  expect(s.project(p.id).revision).toBe(p.revision);
});

it("delivers decoded frames to Pi, asks it to refine after criticism and requires new render evidence", async () => {
  const notes = { rhythm: "两秒", continuity: "无跳切", light: "色板", captions: "无字幕", audio: "静音" };
  const { requests, options } = await localModel([
    { tool: "filmcraft_run", input: { commands: [
      { id: "file.newColorMatte", params: { color: "#ff8040", seconds: 2 } },
      { id: "timeline.place", params: { item: 8, frame: 0 } },
    ], range: { start: 1, end: 26 }, frames: [1, 13, 25] } },
    { tool: "filmcraft_inspect", input: { kind: "critique", round: 1, verdict: "refine", notes: { ...notes, light: "过亮，需调整" } } },
    "第一轮需要调整。",
    { tool: "filmcraft_run", input: { commands: [
      { id: "effects.setParam", params: { clip: 9, effect: "opacity", param: "opacity", value: 80 } },
    ], range: { start: 1, end: 26 }, frames: [3, 9, 17, 22] } },
    { tool: "filmcraft_inspect", input: { kind: "critique", round: 2, verdict: "pass", notes } },
    "请审片。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "两轮精修", width: 320, height: 180, fps: 24 });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "做一个暖色色板并检查。" });
  const result = await s.waitForTurn(turn.id);
  expect(result).toMatchObject({ status: "succeeded" });
  expect(requests.length).toBe(6);
  expect(JSON.stringify(requests[1].messages)).toContain("image_url");
  const reviews = s.reviews(p.id, p.activeBranch);
  expect(reviews.map(r => r.verdict)).toEqual(["refine", "pass"]);
  const evidence = s.conversation(p.id, p.activeBranch).messages.filter(m => m.kind === "review");
  expect(evidence.map(m => m.reviewId)).toEqual(reviews.map(r => r.id));
  expect(reviews[0].frames).toEqual([1, 13, 25]);
  expect(reviews[1].frames).toEqual([3, 9, 17, 22]);
  expect(reviews[1].revision).toBe(s.project(p.id).revision);
  expect(reviews[1].thumbnail.sha256).not.toEqual(reviews[0].thumbnail.sha256);
  const replies = s.conversation(p.id, p.activeBranch).messages.filter(m => m.preview);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ kind: "assistant", text: "请审片。", turn: turn.id,
    preview: { revision: reviews[1].revision, version: s.project(p.id).version } });
  const program = await s.waitForJob(replies[0].preview!.job);
  expect(program).toMatchObject({ revision: reviews[1].revision, status: "succeeded",
    input: { kind: "preview" }, result: { qa: { decodedFrames: s.project(p.id).timeline.frames } } });
  expect(program.input).not.toHaveProperty("range");
});

it("carries unfinished AI reviews over restart and fork, and requires a new edit after a failed critique", async () => {
  const notes = { rhythm: "检查切口", continuity: "色板连续", light: "原色", captions: "无", audio: "检查音轨" };
  const preview = { tool: "filmcraft_inspect", input: { kind: "preview", frames: [6, 7, 8] } };
  const verdict = (round: number, result: string) => ({
    tool: "filmcraft_inspect", input: { kind: "critique", round, verdict: result, notes },
  });
  const split = (frame: number, revisit: number[] = []) => ({ tool: "filmcraft_run",
    input: { commands: [{ id: "timeline.razor", params: { frame } }], frames: [...revisit, frame - 1, frame] } });
  const { requests, options } = await localModel([
    split(7), "暂未评价。", "停在这里。", "已读取工程。",
    { tool: "filmcraft_run", input: { commands: [{ id: "file.exportMedia" }] } },
    preview, verdict(1, "refine"), preview, verdict(2, "pass"), split(20, [6, 7]), verdict(3, "pass"), "改好。",
  ]);
  const first = await studio({ models: options });
  const empty = await first.createProject({ name: "恢复" });
  const p = await first.importFile(empty.id, empty.version, await testClip(first.root));
  const turn = first.ask(p.id, p.version, { mode: "edit", text: "在第七帧切开" });
  expect((await first.waitForTurn(turn.id)).status).toBe("failed");
  const pending = first.project(p.id);
  expect(pending.selfReview).toBe("watch");
  expect(first.reviews(p.id, p.activeBranch)[0]).toMatchObject({
    frames: [6, 7], range: { start: 0, end: 20 },
  });
  await first.close();
  const s = await studio({ models: options, root: first.root });
  const fork = await s.fork(p.id, pending.version, "恢复后继续");
  expect(fork.selfReview).toBe("watch");
  const readOnly = s.ask(p.id, fork.version, { mode: "plan", text: "检查工程" });
  expect((await s.waitForTurn(readOnly.id)).status).toBe("succeeded");
  const stop = s.subscribe(event => {
    if (event.kind === "job" && event.status === "waiting") s.cancel(event.ref!);
  });
  const resumed = s.ask(p.id, fork.version, { mode: "edit", text: "先完成自审" });
  expect(await s.waitForTurn(resumed.id)).toMatchObject({ status: "succeeded" });
  stop();
  expect(s.jobs(p.id).some(j => j.input.kind === "export")).toBe(false);
  expect(JSON.stringify(requests[9].messages)).toContain("精修后");
  expect(s.reviews(p.id, fork.activeBranch).map(r => r.verdict)).toEqual(["refine", "watch", "pass"]);
  const passed = s.project(p.id);
  expect(passed.selfReview).toBe("pass");
  const earlier = await s.navigate(p.id, passed.version, "undo");
  expect(earlier.selfReview).toBe("refine");
  const manual = s.exportFilm(p.id, earlier.version, { format: "h264" });
  expect(manual.approval?.summary).toContain("自审未通过");
  s.cancel(manual.id);
  expect((await s.navigate(p.id, earlier.version, "redo")).selfReview).toBe("pass");
});

it("feeds timestamped words and a validated segmentation overlay into the same Pi tool context", async () => {
  const calls = [
    { tool: "media_inspect", input: { kind: "transcript", asset: "" } },
    { tool: "vision_gen", input: { task: "segment", asset: "", subject: "左半边", range: { start: 1, end: 5 } } },
  ];
  const { options, requests } = await localModel([...calls, "已检查素材。"]);
  const s = await studio({ models: options, workers: [{
    id: "local", scope: "local", tasks: ["segment", "transcribe"], label: "测试", revision: "1",
    async execute({ request, dir, frames, width, height }) {
      if (request.task === "segment") {
        const mask = Buffer.alloc(width * height * frames);
        for (let i = 0; i < mask.length; i += width) mask.fill(255, i, i + width / 2);
        await writeFile(join(dir, "mask.gray"), mask);
      } else await writeFile(join(dir, "transcript.json"), JSON.stringify({
        language: "zh", words: [{ text: "转写记录", start: 0.36, end: 1.17 }],
      }));
    },
  }] });
  const first = await s.createProject({ name: "人物" });
  const p = await s.importFile(first.id, first.version, await testClip(s.root));
  for (const call of calls) call.input.asset = p.assets[0].id;
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "找出对白和画面中的人" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[1].messages)).toContain("转写记录");
  expect(JSON.stringify(requests[2].messages)).toContain("image_url");
  expect(s.jobs(p.id).map(j => j.status)).toEqual(["succeeded", "succeeded"]);
});

it("lets the model list and attach videos, including a direct link request and indirect follow-ups", async () => {
  const {options, requests} = await localModel([
    {tool:"filmcraft_run",input:{commands:[{id:"file.exportMedia",params:{format:"h264",range:{start:1,end:12}}}]}},
    "视频已导出。",
    {tool:"send_video",input:{action:"list"}},
    {tool:"send_video",input:{action:"send",target:"export"}},
    "这是刚才导出的版本。",
    {tool:"send_video",input:{action:"send",target:"latest"}},
    "可以继续剪。",
    {tool:"send_video",input:{action:"send",target:"source"}},
    "这是原片。",
    "只解释，不发送。",
  ]);
  const s = await studio({models:options});
  const first = await s.createProject({name:"成片链接"});
  const p = await s.importFile(first.id,first.version,await testClip(s.root));
  const off = s.subscribe(event => {
    if (event.kind !== "job" || event.status !== "waiting") return;
    const job = s.job(event.ref!);
    setImmediate(() => s.approve(job.id,job.approval!.digest,true));
  });
  const turn = s.ask(p.id,p.version,{mode:"edit",text:"导出这段视频"});
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  off();
  const job = s.jobs(p.id).find(j => j.input.kind === "export")!;
  expect(job.result?.qa?.decodedFrames).toBe(11);
  const follow = s.ask(p.id,p.version,{mode:"plan",text:"你把视频链接发我一下"});
  expect((await s.waitForTurn(follow.id)).status).toBe("succeeded");
  const replies = s.conversation(p.id,p.activeBranch).messages.filter(m=>m.preview);
  expect(replies.map(m=>m.turn)).toEqual([turn.id,follow.id]);
  for (const reply of replies) expect(reply.preview).toMatchObject({delivery:true,job:job.id,revision:p.revision});
  expect(JSON.stringify(requests[2].messages)).toContain("你把视频链接发我一下");
  expect(JSON.stringify(requests[3].messages)).toContain(job.id);
  for (const text of ["刚才那版再给我瞅一眼，我想接着剪","原片也让我看下","我只是问视频链接是什么，别发"]) {
    const next = s.ask(p.id,p.version,{mode:"plan",text});
    expect((await s.waitForTurn(next.id)).status).toBe("succeeded");
  }
  const messages = s.conversation(p.id,p.activeBranch).messages;
  expect(messages.filter(m=>m.preview?.job===job.id)).toHaveLength(3);
  expect(messages.find(m=>m.sourceVideo)?.sourceVideo?.asset).toBe(p.assets[0].id);
  expect(messages.at(-1)).toMatchObject({text:"只解释，不发送。"});
  expect(messages.at(-1)?.preview).toBeUndefined();
  expect(requests).toHaveLength(10);
  expect(s.project(p.id).version).toBe(p.version);

});

it("limits video links to this thread and excludes regional review jobs and unapproved deliveries", async () => {
  const steps: (string | { tool:string; input:object })[] = [];
  const { options, requests } = await localModel(steps);
  const s = await studio({models:options});
  const first = await s.createProject({name:"链接范围"});
  const p = await s.importFile(first.id,first.version,await testClip(s.root));
  const original = await s.preview(p.id,p.version);
  await s.waitForJob(original.id);
  const branch = await s.fork(p.id,p.version,"检查链接");
  const part = await s.preview(branch.id,branch.version,{start:0,end:4});
  await s.waitForJob(part.id);
  const pending = s.exportFilm(branch.id,branch.version,{format:"h264"});
  for (const job of [original,part,pending]) steps.push({tool:"send_video",input:{action:"send",target:"job",id:job.id}});
  steps.push("这些任务都不能直接发送。");
  const turn = s.ask(branch.id,branch.version,{mode:"plan",text:"找出可以发给我看的成片"});
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(requests).toHaveLength(4);
  expect(s.conversation(branch.id,branch.activeBranch).messages.some(m=>m.preview)).toBe(false);
  expect(s.job(pending.id).status).toBe("waiting");
});
