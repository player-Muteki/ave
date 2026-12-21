import { expect, it } from "vitest";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeDispatcher } from "../src/native-rpc.js";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

async function nativeCaptionCandidate(s: Awaited<ReturnType<typeof studio>>, sourceSha256?: string) {
  const view = await s.native.create({ name: "原生沙箱", snapshot: {
    format: "ave", schemaVersion: 1,
    assets: sourceSha256 ? [{ id: "A", sha256: sourceSha256, videoTimeBase: [1, 25] }] : [],
    fonts: [{ id: "font", sha256: "b".repeat(64) }],
    sequence: {
      id: "sequence", size: [160, 90], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "captions", kind: "caption", cues: [
        { id: "line-1", frames: [10, 15], text: "原稿", fontId: "font" },
      ] }],
    }, constraints: [], annotations: [],
  } });
  const { candidate } = await s.native.createCandidate(view.project.id, 1, "候选");
  return { view, candidate };
}

async function askNativeTurn(
  s: Awaited<ReturnType<typeof studio>>,
  project: string,
  candidate: string,
  version: number,
  mode: "plan" | "edit",
  text: string,
) {
  const rpc = nativeDispatcher(s.native, undefined, s.nativeChat);
  const { value } = await rpc({ role: "owner" as const, device: randomUUID() }, "native.chat.ask", {
    project, candidate, version, prompt: { mode, text },
  });
  const turn = value as { id: string };
  return s.waitForTurn(turn.id);
}

it("P4-04 drives a native candidate through the real Pi SDK on loopback", async () => {
  const steps: Parameters<typeof localModel>[0] = [];
  const { options, requests } = await localModel(steps);
  const s = await studio({ models: options });
  const view = await s.native.create({ name: "原生回放", snapshot: {
    format: "ave", schemaVersion: 1, assets: [],
    fonts: [{ id: "font", sha256: "b".repeat(64) }],
    sequence: {
      id: "sequence", size: [160, 90], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "captions", kind: "caption", cues: [{ id: "line-1", frames: [10, 15], text: "原稿", fontId: "font" }] }],
    }, constraints: [], annotations: [],
  } });
  const { candidate } = await s.native.createCandidate(view.project.id, 1, "候选");
  const edit = { tool: "native_edit", input: {
    candidate: candidate.id,
    requestId: "p4-edit",
    operations: [{ op: "caption.edit", cueId: "line-1", text: "候选修改" }],
  } };
  steps.push(edit, "只返回计划。", edit, { tool: "native_inspect", input: { kind: "objects", target: "candidate" } }, "候选已更新。");
  const rpc = nativeDispatcher(s.native, undefined, s.nativeChat);
  const owner = { role: "owner" as const, device: randomUUID() };
  for (const mode of ["plan", "edit"] as const) {
    const { value } = await rpc(owner, "native.chat.ask", {
      project: view.project.id, candidate: candidate.id, version: 1,
      prompt: { mode, text: "核对字幕" },
    });
    const turn = value as { id: string };
    expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
    const current = s.native.getCandidate(view.project.id, candidate.id);
    expect(current.version).toBe(mode === "plan" ? 1 : 2);
  }
  expect(requests).toHaveLength(5);
  expect(requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name).sort()).toEqual([
    "bash", "edit", "native_edit", "native_inspect", "native_pixelweave", "read", "write",
  ]);
  expect(JSON.stringify(requests)).not.toContain(s.root);
  expect(JSON.stringify(requests[1].messages)).toContain("只出方案");
  expect(JSON.stringify(requests[4].messages.at(-1))).toContain("候选修改");
  expect((await s.native.get(view.project.id)).head.id).toBe(view.head.id);
});

it("keeps native plan mode read-only across Scratch and candidate tools", async () => {
  const steps: Parameters<typeof localModel>[0] = [];
  const { options, requests } = await localModel(steps);
  const s = await studio({ models: options });
  const { view, candidate } = await nativeCaptionCandidate(s);
  steps.push(
    { tool: "write", input: { path: "plan.txt", content: "forbidden" } },
    { tool: "bash", input: { command: "echo forbidden > plan.txt" } },
    { tool: "native_edit", input: {
      candidate: candidate.id, requestId: "plan-forbidden",
      operations: [{ op: "caption.edit", cueId: "line-1", text: "forbidden" }],
    } },
    { tool: "read", input: { path: "plan.txt" } },
    "只读计划完成。",
  );
  expect((await askNativeTurn(s, view.project.id, candidate.id, 1, "plan", "只出方案")).status).toBe("succeeded");
  expect(requests).toHaveLength(5);
  for (const index of [1, 2, 3]) {
    expect(JSON.stringify(requests[index].messages.at(-1))).toContain("只出方案");
  }
  expect(JSON.stringify(requests[4].messages.at(-1))).toContain("ENOENT");
  expect(s.native.getCandidate(view.project.id, candidate.id).version).toBe(1);
  expect((await s.native.get(view.project.id)).head.id).toBe(view.head.id);
});

it("restores the exact native Scratch checkpoint after restart without moving source or working head", async () => {
  const steps: Parameters<typeof localModel>[0] = [];
  const { options, requests } = await localModel(steps);
  const s = await studio({ models: options });
  const source = join(s.root, "source.mov");
  await writeFile(source, "original-source");
  const sourceSha256 = createHash("sha256").update("original-source").digest("hex");
  const { view, candidate } = await nativeCaptionCandidate(s, sourceSha256);
  const working = { head: view.head.id, contentHash: view.head.contentHash };

  steps.push(
    { tool: "write", input: {
      path: "make-operations.js",
      content: 'console.log(JSON.stringify([{op:"caption.edit",cueId:"line-1",text:"脚本候选"}]))',
    } },
    { tool: "bash", input: { command: "js-exec make-operations.js > operations.json" } },
    { tool: "native_edit", input: {
      candidate: candidate.id, requestId: "script-restart", batchFile: "operations.json",
    } },
    { tool: "write", input: { path: "resume.txt", content: "exact-checkpoint" } },
    "已生成并应用脚本。",
  );
  expect((await askNativeTurn(s, view.project.id, candidate.id, 1, "edit", "生成并应用操作")).status).toBe("succeeded");
  expect(s.native.getCandidate(view.project.id, candidate.id).version).toBe(2);
  const rpc = nativeDispatcher(s.native, undefined, s.nativeChat);
  const query = {project:view.project.id, candidate:candidate.id};
  const ownerPage = await rpc({role:"owner",device:randomUUID()}, "native.chat.page", query);
  const viewerPage = await rpc({role:"viewer",device:randomUUID()}, "native.chat.page", query);
  expect(JSON.stringify(ownerPage.value)).toContain("js-exec make-operations.js > operations.json");
  expect(JSON.stringify(viewerPage.value)).not.toContain('"trace":');
  const edited = await s.native.candidateSnapshot(view.project.id, candidate.id);
  expect(edited.sequence.tracks.flatMap(track => track.kind === "caption" ? track.cues : [])[0]!.text).toBe("脚本候选");
  expect((await s.native.get(view.project.id)).head.id).toBe(working.head);
  expect(requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name).sort()).toEqual([
    "bash", "edit", "native_edit", "native_inspect", "native_pixelweave", "read", "write",
  ]);
  const checkpointHead = s.native.getCandidate(view.project.id, candidate.id).head;
  await s.close();

  const db = new DatabaseSync(join(s.root, "ave.sqlite"));
  const checkpoint = db.prepare("SELECT project,candidate,revision FROM native_pi_checkpoints").get();
  expect(checkpoint).toEqual({ project: view.project.id, candidate: candidate.id, revision: checkpointHead });
  const foreignKeys = db.prepare("PRAGMA foreign_key_list(native_pi_checkpoints)").all() as { table: string }[];
  expect(foreignKeys.map(key => key.table).sort()).toEqual(["native_candidates", "native_projects"]);
  db.close();

  const resumed = await studio({ root: s.root, models: options });
  const offset = requests.length;
  steps.push(
    { tool: "read", input: { path: "resume.txt" } },
    { tool: "read", input: { path: "operations.json" } },
    { tool: "native_inspect", input: { kind: "context" } },
    "恢复成功。",
  );
  const head = resumed.native.getCandidate(view.project.id, candidate.id).head;
  expect((await askNativeTurn(resumed, view.project.id, candidate.id, 2, "plan", "读取恢复的脚本")).status).toBe("succeeded");
  expect(JSON.stringify(requests[offset + 1].messages.at(-1))).toContain("exact-checkpoint");
  expect(JSON.stringify(requests[offset + 2].messages.at(-1))).toContain("脚本候选");
  expect(JSON.stringify(requests[offset + 3].messages.at(-1))).toContain(head);
  expect(resumed.native.getCandidate(view.project.id, candidate.id).version).toBe(2);
  const current = await resumed.native.get(view.project.id);
  expect(current.head.id).toBe(working.head);
  expect(current.head.contentHash).toBe(working.contentHash);
  expect(await readFile(source, "utf8")).toBe("original-source");
  expect(JSON.stringify(requests)).not.toContain(s.root);
});

it("rebuilds from the current native head when an exact checkpoint is missing", async () => {
  const steps: Parameters<typeof localModel>[0] = [];
  const { options, requests } = await localModel(steps);
  const s = await studio({ models: options });
  const { view, candidate } = await nativeCaptionCandidate(s);
  const workingHead = view.head.id;
  steps.push(
    { tool: "write", input: { path: "stale.txt", content: "stale-script" } },
    "旧会话标记",
  );
  expect((await askNativeTurn(s, view.project.id, candidate.id, 1, "edit", "创建旧脚本")).status).toBe("succeeded");
  await s.close();

  const resumed = await studio({ root: s.root, models: options });
  const external = await resumed.native.editCandidate({
    project: view.project.id,
    candidate: candidate.id,
    requestId: "external-head-move",
    expectedVersion: 1,
    operations: [{ op: "caption.edit", cueId: "line-1", text: "外部修改" }],
  });
  const currentHead = external.candidate.head;
  expect(currentHead).not.toBe(view.head.id);
  const offset = requests.length;
  steps.push(
    { tool: "read", input: { path: "stale.txt" } },
    { tool: "native_inspect", input: { kind: "context" } },
    "已从当前视图重建。",
  );
  expect((await askNativeTurn(resumed, view.project.id, candidate.id, 2, "plan", "恢复当前头")).status).toBe("succeeded");
  expect(JSON.stringify(requests[offset].messages)).not.toContain("旧会话标记");
  expect(JSON.stringify(requests[offset + 1].messages.at(-1))).toContain("ENOENT");
  expect(JSON.stringify(requests[offset + 2].messages.at(-1))).toContain(currentHead);
  const conversation = resumed.nativeChat.nativeLog.page(view.project.id, candidate.id);
  expect(conversation.messages.some(message => message.kind === "notice" &&
    message.text.includes("未找到") && message.text.includes(currentHead) && message.text.includes("未附加旧脚本"))).toBe(true);
  expect(resumed.native.getCandidate(view.project.id, candidate.id).version).toBe(2);
  expect((await resumed.native.get(view.project.id)).head.id).toBe(workingHead);
});
