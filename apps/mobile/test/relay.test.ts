import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { WebSocket } from "ws";
import { it, expect, onTestFinished, vi } from "vitest";
import { versionOf, type Socket } from "@ave/client-sdk";
import type { StudioEvent } from "@ave/contracts";
import { studio } from "../../../services/daemon/test/fixture.js";
import { listen } from "../../../services/daemon/src/network.js";
import { startRelay } from "../../../services/daemon/test/relay-fixture.js";
import { testClip } from "../../../services/daemon/test/media-fixture.js";
import { localModel } from "../../../services/daemon/test/pi-fixture.js";
import { Fleet } from "../src/fleet.js";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const until = (test: () => void) => vi.waitFor(test, { timeout: 12_000 });

it("recovers a phone upload and a lost commit over the Rust relay, replays approvals and downloads verified output", async () => {
  const relay = await startRelay();
  const { options, requests } = await localModel([
    { tool: "filmcraft_run", input: { commands: [{ id: "timeline.razor", params: { frame: 24 } }], frames: [22, 23, 24, 25] } },
    { tool: "filmcraft_inspect", input: { kind: "critique", round: 1, verdict: "pass", notes: {
      rhythm: "一秒", continuity: "色块连续", captions: "无遮挡", light: "亮度稳定", audio: "正弦信号",
    } } },
    { tool: "filmcraft_run", input: { commands: [{ id: "file.exportMedia", params: { format: "h264", loudnessLufs: -16 } }] } },
    "请核对已审批的成片。",
  ]);
  const first = await studio({ models: options });
  let server = await listen(first, { relay });
  const p = await first.createProject({ name: "远程审片样片" });
  const padding = Buffer.alloc(1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4);
  const marker = "only-inside-the-original-media";
  padding.write(marker, 1024);
  const source = Buffer.concat([await readFile(await testClip(first.root)), padding]);
  const prompt = "第 24 帧切开并送审导出";
  const events: StudioEvent[] = [];
  let wire!: WebSocket;
  let packets = 0, leaked = false;
  const check = (chunk: Buffer) => {
    packets++;
    if ([p.name, p.id, prompt, marker, "upload.chunk", "job.approve"].some(value => chunk.includes(value))) leaked = true;
  };
  const fleet = new Fleet({
    random: n => randomBytes(n),
    socket(url) {
      const socket = wire = new WebSocket(url);
      const send = socket.send.bind(socket);
      socket.send = bytes => { check(Buffer.from(bytes)); send(bytes); };
      socket.on("message", bytes => check(Buffer.from(bytes as ArrayBuffer)));
      return socket as unknown as Socket;
    },
  }, { async write() {}, async all() { return []; }, async remove() {} }, (_, e) => events.push(e));
  onTestFinished(async () => { await fleet.stop(); await server.close(); });
  await until(() => expect(server.relayReady).toBe(true));
  const key = await fleet.add(JSON.stringify(server.invite("operator")), "随身审片");
  const session = fleet.session(key);
  session.library.select(p.id);
  await until(() => expect(session.row().library.project?.id).toBe(p.id));

  // Stop the workstation after a complete 64 KiB chunk (multiple Noise messages).
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const offsets: number[] = [], ids = new Set<string>();
  const task = session.upload(versionOf(p), {
    bytes: source.length, name: "补拍.mp4", async read(at, length) {
      if (at >= 65536) await ready;
      return source.subarray(at, at + length);
    },
  }, { signal: AbortSignal.timeout(20_000), started: id => ids.add(id), progress: n => offsets.push(n) });
  void task.catch(() => {});
  await until(() => expect(offsets).toContain(65536));
  await server.close();
  await first.close();
  await until(() => expect(session.row().connected).toBe(false));
  const second = await studio({ root: first.root, models: options });
  server = await listen(second, { relay });
  // Drop the successful upload.finish response after the revision is durable.
  let dropped = false;
  const off = second.subscribe(event => {
    if (event.kind === "project" && !dropped) { dropped = true; wire.terminate(); }
  });
  release();
  await until(() => expect(server.relayReady).toBe(true));
  fleet.resume();
  const imported = await task;
  off();
  expect(dropped).toBe(true);
  expect(ids.size).toBe(1);
  expect(offsets.slice(0, 3)).toEqual([0, 65536, 65536]);
  expect(offsets.at(-1)).toBe(source.length);
  expect(imported.version).toBe(p.version + 1);
  expect(imported.assets.map(a => a.source.sha256)).toEqual([hash(source)]);

  const turn = await session.call("chat.ask", { ...versionOf(imported), prompt: { text: prompt, mode: "edit" } });
  wire.terminate();
  await until(() => expect(session.row().library.jobs.some(j => j.status === "waiting")).toBe(true));
  const approval = session.row().library.jobs.find(j => j.status === "waiting")!;
  expect(approval.input.kind).toBe("export");
  expect(events.some(e => e.ref === approval.id && e.status === "waiting")).toBe(true);
  expect(approval.result).toBeUndefined();
  await session.call("job.approve", { job: approval.id, digest: approval.approval!.digest, allow: true });
  expect((await second.waitForTurn(turn.id)).status).toBe("succeeded");
  const output = await session.call("job.get", { job: approval.id });
  expect(output.result?.qa).toMatchObject({ decodedFrames: 48, streams: 2, loudness: { targetLufs: -16 } });
  expect(requests).toHaveLength(4);
  const parts: Buffer[] = [];
  const blob = await session.download({ kind: "job", id: output.id }, async bytes => { parts.push(Buffer.from(bytes)); },
    { expected: output.result!.blob, chunkSize: 16384 });
  expect(parts.length).toBeGreaterThan(1);
  expect(hash(Buffer.concat(parts))).toBe(blob.sha256);
  expect(second.project(p.id).timeline.tracks[0].clips).toHaveLength(2);
  expect(events.slice(1).every((e, i) => e.seq === events[i].seq + 1)).toBe(true);
  expect(packets).toBeGreaterThan(50);
  expect(leaked).toBe(false);
}, 540_000);
