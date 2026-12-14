import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { it, expect, onTestFinished, vi } from "vitest";
import { connect, pair, type Connection, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { studio } from "./fixture.js";

export const transport = {
  random: (n: number) => randomBytes(n),
  socket: (url: string) => new WebSocket(url) as unknown as Socket,
};

it("pins the desktop key, pairs once, enforces HTTP-independent roles and disconnects revoked devices", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport);
  onTestFinished(async () => { owner.close(); await server.close(); });
  const ticket = await owner.call("device.invite", { role: "viewer" });
  const idle = { jobs: 0, approvals: 0, turns: 0, phones: 0 };
  expect(await owner.call("workstation.activity", {})).toEqual(idle);
  const view = await pair(ticket, "随身手机", transport);
  const bad = { code: "PERMISSION_DENIED" };
  expect(view.role).toBe("viewer");
  await expect(pair(ticket, "复用", transport)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  expect(await owner.call("workstation.activity", {})).toEqual({ ...idle, phones: 1 });
  await expect(view.call("workstation.activity", {})).rejects.toMatchObject(bad);
  await expect(view.call("device.list", {})).rejects.toMatchObject(bad);
  await expect(view.call("model.catalog", {})).rejects.toMatchObject(bad);
  await expect(view.call("project.create", { name: "绕过权限" })).rejects.toMatchObject(bad);
  const p = await owner.call("project.create", { name: "雪原" });
  expect(await view.call("project.get", { project: p.id })).toEqual(p);
  const [entry] = await owner.call("device.list", {});
  expect(entry).toMatchObject({ name: "随身手机", role: "viewer" });
  expect(JSON.stringify(entry)).not.toContain(view.access.token);
  const lost = vi.fn();
  view.onClose(lost);
  await owner.call("device.revoke", { device: entry.id });
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  expect(await owner.call("workstation.activity", {})).toEqual(idle);
  await expect(connect(view.access, transport)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  expect(await owner.call("device.list", {})).toEqual([]);
});

it("replays more than a page after afterSeq, then delivers live events in order", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport);
  let remote: Connection | undefined;
  onTestFinished(async () => { owner.close(); remote?.close(); await server.close(); });
  const ticket = await owner.call("device.invite", { role: "operator" });
  remote = await pair(ticket, "平板", transport);
  const p = await owner.call("project.create", { name: "雨" });
  await expect(remote.call("device.invite", { role: "operator" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(remote.call("model.login", { method: "browser" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(remote.call("model.prefer", { preferred: null })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(remote.call("project.run", { project: p.id, version: 1, commands: [{ id: "track.add" }] }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await vi.waitFor(() => expect(remote!.seq).toBeGreaterThan(0));
  const afterSeq = remote.seq;
  remote.close();
  for (let i = 2; i < 275; i++) service.decide(p.id, p.version, "revise", String(i));
  const events: number[] = [];
  remote = await connect(remote.access, transport, { afterSeq, onEvent: e => events.push(e.seq) });
  await remote.call("review.decide", { project: p.id, version: p.version, choice: "accept" });
  const expected = service.events(afterSeq, 512).map(e => e.seq);
  await vi.waitFor(() => expect(events).toEqual(expected));
  expect(remote.seq).toBe(expected.at(-1));
});

it("can turn LAN access off without losing local edits or keeping an untracked remote socket", async () => {
  const s = await studio();
  const server = await listen(s, { managed: true, port: 0 });
  const owner = await connect(server.owner, transport);
  onTestFinished(async () => { owner.close(); await server.close(); });
  await expect(owner.call("device.invite", { role: "operator" })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  await server.setLan(true);
  const invite = await owner.call("device.invite", { role: "operator" });
  const local = "ws://127.0.0.1:" + server.port + "/ave";
  const remote = await pair({ ...invite, urls: [local] }, "手机", transport);
  await expect(connect({ ...server.owner, urls: [local] }, transport)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  await server.setLan(false);
  await vi.waitFor(() => expect(remote.connected).toBe(false));
  expect(await owner.call("project.list", {})).toEqual([]);
  expect(owner.connected).toBe(true);
});
