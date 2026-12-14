import { expect, it } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

it("persists a suspended export and only publishes a fully decoded film after one approval", async () => {
  const first = await studio();
  const empty = await first.createProject({ name: "导出" });
  const p = await first.importFile(empty.id, empty.version, await testClip(first.root));
  const job = first.exportFilm(p.id, p.version, { format: "h264" });
  expect(job.status).toBe("waiting");
  expect(first.activity()).toEqual({ jobs: 0, approvals: 1, turns: 0 });
  expect(job.result).toBeUndefined();
  expect(first.listProjects()[0].activity).toMatchObject([
    { branch: p.activeBranch, waiting: 1, running: 0, queued: 0, turn: null },
  ]);
  expect(first.jobs(p.id).find(j => j.id === job.id)?.approval?.digest).toHaveLength(64);
  await first.close();
  const second = await studio({ root: first.root });
  expect(second.job(job.id)).toEqual(job);
  expect(second.activity().approvals).toBe(1);
  second.approve(job.id, job.approval!.digest, true);
  expect(() => second.approve(job.id, job.approval!.digest, true)).toThrow();
  const finished = await second.waitForJob(job.id);
  expect(finished).toMatchObject({ status: "succeeded", result: { qa: {
    decodedFrames: 48, audio: true, video: true, streams: 2,
  }, blob: { mediaType: "video/mp4" } } });
  expect(finished.result!.blob.sha256).toHaveLength(64);
  expect(second.activity()).toEqual({ jobs: 0, approvals: 0, turns: 0 });
  expect(second.listProjects()[0].activity).toMatchObject([{ branch: p.activeBranch, waiting: 0 }]);
});

it("renders frame ranges, deduplicates proxies, replays events and refuses obsolete approvals", async () => {
  const s = await studio();
  const start = await s.createProject({ name: "审片" });
  const p = await s.importFile(start.id, start.version, await testClip(s.root));
  const events = s.events(0);
  const seen: number[] = [];
  const off = s.subscribe(event => seen.push(event.seq));
  const range = { start: 12, end: 24 };
  const clip = await s.preview(p.id, p.version, range);
  expect((await s.waitForJob(clip.id)).result?.qa?.decodedFrames).toBe(12);
  const proxy = await s.proxy(p.id, p.version, p.assets[0].id);
  expect((await s.proxy(p.id, p.version, p.assets[0].id)).id).toBe(proxy.id);
  expect((await s.waitForJob(proxy.id)).status).toBe("succeeded");
  const request = s.exportFilm(p.id, p.version, { format: "h264" });
  expect(() => s.approve(request.id, "a".repeat(64), true)).toThrow();
  await s.edit(p.id, p.version, [{ id: "timeline.razor", params: { frame: 24 } }]);
  expect(() => s.approve(request.id, request.approval!.digest, true)).toThrow(/版本/);
  expect(s.cancel(request.id).status).toBe("cancelled");
  expect(s.job(request.id).result).toBeUndefined();
  off();
  expect(s.events(events.at(-1)!.seq).map(e => e.seq)).toEqual(seen);
});
