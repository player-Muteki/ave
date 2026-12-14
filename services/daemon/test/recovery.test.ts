import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StudioEvent } from "@ave/contracts";
import { Store } from "../src/store.js";
import { Conversations } from "../src/pi/conversations.js";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";
import { testClip } from "./media-fixture.js";

async function timeline() {
  const s = await studio();
  const empty = await s.createProject({ name: "审批" });
  const p = await s.importFile(empty.id, empty.version, await testClip(s.root));
  return { s, p };
}

it("reclaims only abandoned engine directories under the writer lock and preserves manual edits", async () => {
  const { s, p } = await timeline();
  const root = s.root;
  await s.close();
  const store = new Store(root);
  let work: string, replaced: string, checkout: string;
  const foreign = join(root, "model-AbCdEf");
  const cut = join(root, "cut-manual");
  try {
    work = await store.staging.create("model");
    checkout = await store.staging.create("checkout");
    await writeFile(join(checkout, "project.fcproj"), "portable");
    replaced = await store.staging.create("render");
    await writeFile(join(work, "source.rgb"), "private");
    await rename(replaced, cut);
    await writeFile(join(cut, "manual.fcproj"), "manual");
    for (const dir of [replaced, foreign]) {
      await mkdir(dir);
      await writeFile(join(dir, "keep"), "owned");
    }
    await expect(studio({ root })).rejects.toMatchObject({ code: "WORKER_BUSY" });
    expect((await stat(work)).isDirectory()).toBe(true);
  } finally { store.close(); }
  const restored = await studio({ root });
  await expect(stat(work)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  for (const dir of [replaced, foreign]) expect(await readFile(join(dir, "keep"), "utf8")).toBe("owned");
  expect(await readFile(join(cut, "manual.fcproj"), "utf8")).toBe("manual");
  expect(restored.project(p.id)).toEqual(p);
  expect((await restored.waitForJob((await restored.preview(p.id, p.version)).id)).status).toBe("succeeded");
  await restored.close();
  const checked = new Store(root);
  try { expect(checked.db.prepare("SELECT count(*) AS n FROM staging").get()?.n).toBe(0); }
  finally { checked.close(); }
});

it("delivers committed events in journal order when a subscriber writes or disconnects", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "日志" });
  await s.close();
  const store = new Store(s.root);
  try {
    const at = store.latest();
    const first = { kind: "devices" as const, project: p.id, ref: p.id, branch: p.activeBranch };
    const seen: StudioEvent[] = [];
    store.subscribe(event => {
      if (event.seq === at + 1) store.record({ ...first, summary: "nested" });
    });
    store.subscribe(() => { throw new Error("disconnect"); });
    store.subscribe(event => seen.push(event));
    expect(() => store.transaction(() => {
      store.record(first);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(seen).toHaveLength(0);
    store.transaction(() => {
      store.record(first);
      store.record({ ...first, summary: "second" });
    });
    expect(seen.map(e => e.summary)).toEqual([undefined, "second", "nested"]);
    expect(seen).toEqual(store.events(at));
  } finally { store.close(); }
});

it("expires outstanding approvals on the clock and on restart without another client request", async () => {
  const { s, p } = await timeline();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const first = s.exportFilm(p.id, p.version, { format: "wav" });
    const pending = s.waitForJob(first.id);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = s.exportFilm(p.id, p.version, { format: "flac" });
    await vi.advanceTimersByTimeAsync(first.approval!.expiresAt - Date.now());
    expect(s.job(first.id)).toMatchObject({ status: "rejected", step: "审批已过期" });
    expect((await pending).result).toBeUndefined();
    expect(() => s.approve(first.id, first.approval!.digest, true)).toThrow(/过期/);
    expect(s.job(second.id).status).toBe("waiting");
    await s.close();
    vi.setSystemTime(second.approval!.expiresAt + 1);
    const reopened = await studio({ root: s.root });
    expect(reopened.job(second.id)).toMatchObject({ status: "rejected", step: "审批已过期" });
    expect(reopened.listProjects()[0].activity[0].waiting).toBe(0);
    await reopened.close();
  } finally { vi.useRealTimers(); }
});

it("releases waiters on a revision change but keeps the same approval across metadata changes", async () => {
  const { s, p } = await timeline();
  const at = s.latest();
  const events: StudioEvent[] = [];
  const off = s.subscribe(e => events.push(e));
  const job = s.exportFilm(p.id, p.version, { format: "h264" });
  const finished = s.waitForJob(job.id);
  await s.notifications(p.id, p.version, false);
  expect(s.job(job.id).status).toBe("waiting");
  await s.fork(p.id, p.version, "备选");
  expect(s.job(job.id)).toMatchObject({ status: "cancelled", step: expect.stringContaining("版本") });
  expect((await finished).result).toBeUndefined();
  expect(() => s.approve(job.id, job.approval!.digest, true)).toThrow(/版本/);
  expect(events).toEqual(s.events(at));
  expect(events.at(-1)?.notify).toBe(false);
  off();
});

it("reconciles interrupted turns and partial messages without touching completed tools", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "恢复" });
  await s.close();
  const store = new Store(s.root);
  try {
    const c = new Conversations(store);
    const turn = c.begin(p.id, p.activeBranch, { text: "试剪", mode: "edit" });
    c.message(turn, { kind: "tool", tool: "read", text: "技能", status: "succeeded" });
    c.message(turn, { kind: "assistant", text: "方案", status: "running" });
    c.message(turn, { kind: "tool", tool: "filmcraft_run", text: "导出", status: "running" });
    c.set({ ...turn, status: "waiting" });
  } finally { store.close(); }
  const reopened = await studio({ root: s.root });
  const result = reopened.conversation(p.id, p.activeBranch);
  expect(result.turn?.status).toBe("failed");
  expect(result.messages.map(m => m.status)).toEqual([undefined, "succeeded", "failed", "failed"]);
});

it("leaves Pi approval state immediately after a user accepts, before the export finishes", async () => {
  const { options } = await localModel([
    { tool: "filmcraft_run", input: { commands: [{ id: "file.exportMedia" }] } }, "已完成。",
  ]);
  const s = await studio({ models: options });
  const empty = await s.createProject({ name: "审批进度" });
  const p = await s.importFile(empty.id, empty.version, await testClip(s.root));
  const states: string[] = [];
  s.subscribe(event => {
    if (event.kind === "conversation" && event.status === "waiting") {
      const job = s.jobs(p.id).find(j => j.status === "waiting")!;
      s.approve(job.id, job.approval!.digest, true);
    }
    if (event.kind === "job" && event.status === "running")
      states.push(s.conversation(p.id, p.activeBranch).turn!.status);
  });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "导出" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(states.length).toBeGreaterThan(0);
  expect(new Set(states)).toEqual(new Set(["running"]));
});
