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

it("settles the protocol in the handshake and reaches the native surface on version 3", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport);
  onTestFinished(async () => { owner.close(); await server.close(); });

  // The client declares version 3, so the daemon routes native methods to it.
  const projects = await owner.call("native.project.list" as never, {} as never) as unknown as unknown[];
  expect(Array.isArray(projects)).toBe(true);

  // A version 2 method still works on the same connection: version 3 reaches
  // both surfaces, it does not replace the old one.
  expect(await owner.call("workstation.activity", {})).toMatchObject({ phones: 0 });
});

it("refuses a native method on a connection that declared version 2", async () => {
  // A client that declares nothing is version 2, which is what every client
  // built before the native backend sends. It must not be served a payload it
  // cannot parse, so the daemon routes its calls to the version 2 dispatcher,
  // which does not know the method.
  const service = await studio();
  const server = await listen(service);
  onTestFinished(async () => { await server.close(); });

  // The SDK now declares version 3. To speak the older handshake, the frame it
  // sends is stripped of the protocol it would otherwise declare.
  const { Connection } = await import("@ave/client-sdk");
  const send = (Connection.prototype as unknown as {
    send(header: unknown, data?: Uint8Array): void;
  }).send;
  const stripped: string[] = [];
  (Connection.prototype as unknown as { send: unknown }).send = function (header: unknown, data?: Uint8Array) {
    if (header && typeof header === "object" && (header as { type?: string }).type === "auth") {
      const { protocol: _declared, ...rest } = header as Record<string, unknown>;
      stripped.push(String(_declared));
      return send.call(this, rest, data);
    }
    return send.call(this, header, data);
  };
  onTestFinished(() => { (Connection.prototype as unknown as { send: unknown }).send = send; });

  const legacy = await connect(server.owner, transport);
  onTestFinished(() => legacy.close());
  // The frame really went out without a protocol.
  expect(stripped).toEqual(["3"]);

  await expect(legacy.call("native.project.list" as never, {} as never))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});
