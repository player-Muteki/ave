import { it, expect } from "vitest";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";

const path = "notes/tracks.json";
const recipe = (video: number) => JSON.stringify([{ id: "sequence.addTracks", params: { video } }]);
const apply = { tool: "filmcraft_run", input: { batchFile: path, label: "分支轨道" } };

it("executes an isolated script's JSON as a normal atomic batch after a restart and forks the right Pi leaf", async () => {
  const model = await localModel([
    { tool: "bash", input: { command: "mkdir -p notes && js-exec -c 'console.log(JSON.stringify(" + recipe(1) + "))' > " + path } },
    "早期的脚本已经写好。",
    apply, "应用了一个视频轨。",
    { tool: "write", input: { path, content: recipe(3) } }, "后来的脚本覆盖了。",
    { tool: "read", input: { path } }, apply, "分支使用了最初的脚本。",
    apply, "主线使用了最新的脚本。",
  ]);
  const initial = await studio({ models: model.options });
  const p = await initial.createProject({ name: "脚本与分支" });
  const request = { text: "写入分轨脚本", mode: "edit" as const };
  const first = initial.ask(p.id, p.version, request);
  expect((await initial.waitForTurn(first.id)).status).toBe("succeeded");
  expect(initial.conversation(p.id, p.activeBranch).messages.find(e => e.tool === "bash")?.status).toBe("succeeded");
  const cwd = join(initial.root, "pi", p.id, p.activeBranch, "scratch");
  expect(await readdir(cwd)).toEqual([]);
  await initial.close();
  const s = await studio({ models: model.options, root: initial.root });
  const ask = async (text: string) => {
    const turn = s.ask(p.id, s.project(p.id).version, { ...request, text });
    expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
    return s.project(p.id);
  };
  const main = await ask("应用脚本");
  expect(main.version).toBe(p.version + 1);
  expect(main.timeline.tracks.length).toBe(p.timeline.tracks.length + 1);
  await ask("改写脚本");
  const branch = await s.fork(p.id, main.version, "从最初开始", p.revision);
  const alternative = await ask("用分支脚本");
  const inherited = JSON.stringify(model.requests[6].messages);
  expect(inherited).toContain("早期的脚本已经写好");
  expect(inherited).not.toContain("后来的脚本覆盖了");
  expect(alternative.timeline.tracks).toHaveLength(branch.timeline.tracks.length + 1);
  expect(s.conversation(p.id, branch.activeBranch).messages.find(e => e.tool === "read")?.status).toBe("succeeded");
  await s.switchBranch(p.id, alternative.version, p.activeBranch);
  const latest = await ask("回到原分支的脚本");
  expect(latest.timeline.tracks).toHaveLength(main.timeline.tracks.length + 3);
  const undone = await s.navigate(p.id, latest.version, "undo");
  expect(undone.revision).toBe(main.revision);
});

it("uses the same path, approval and batch checks for JSON from scripts as for inline edits", async () => {
  const file = "edits.json";
  const unsafe = JSON.stringify([{ id: "sequence.addTracks" }, { id: "file.open", params: { path: "other.fcproj" } }]);
  const { options } = await localModel([
    { tool: "write", input: { path: file, content: unsafe } },
    { tool: "filmcraft_run", input: { batchFile: file } },
    { tool: "filmcraft_run", input: { batchFile: "../settings" } },
    { tool: "filmcraft_run", input: { batchFile: file, commands: [{ id: "sequence.addTracks" }] } },
    { tool: "write", input: { path: file, content: JSON.stringify([{ id: "file.exportMedia" }]) } },
    { tool: "filmcraft_run", input: { batchFile: file } }, "没有提交修改。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "禁止越界" });
  const turn = s.ask(p.id, p.version, { text: "验证脚本边界", mode: "edit" });
  await s.waitForTurn(turn.id);
  expect(s.project(p.id).version).toEqual(1);
  expect(s.jobs(p.id)).toEqual([]);
  const runs = s.conversation(p.id, p.activeBranch).messages.filter(m => m.tool === "filmcraft_run");
  expect(runs.filter(r => r.status === "failed").length).toBe(4);
});
