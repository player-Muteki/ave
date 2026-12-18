import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { expect, it, vi, onTestFinished } from "vitest";
import type { Socket } from "@ave/client-sdk";
import { studio } from "../../../services/daemon/test/fixture.js";
import { listen } from "../../../services/daemon/src/network.js";
import { Fleet, type Saved, type Secrets } from "../src/fleet.js";

const transport = { random: (n: number) => randomBytes(n), socket: (url: string) => new WebSocket(url) as unknown as Socket };
function memory(): Secrets {
  const hosts = new Map<string, Saved>();
  return {
    async all() { return structuredClone([...hosts.values()]); },
    async write(v) { hosts.set(v.access.key, structuredClone(v)); },
    async remove(key) { hosts.delete(key); },
  };
}

it.each(["cancel", "forget"])("stops an upload waiting offline on %s", async action => {
  const service = await studio();
  const p = await service.createProject({ name: "断线取消" });
  const server = await listen(service);
  const fleet = new Fleet(transport, memory(), vi.fn());
  let stopped = false;
  onTestFinished(async () => { await fleet.stop(); if (!stopped) await server.close(); });
  const key = await fleet.add(JSON.stringify(server.invite("operator")), "手机");
  const session = fleet.session(key);
  const controller = new AbortController();
  const offsets: number[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const task = session.upload({ project: p.id, version: p.version }, {
    name: "interrupted.mp4", bytes: 131072, async read(at, length) {
      if (at > 0) await wait;
      return new Uint8Array(length);
    },
  }, { signal: controller.signal, progress: n => offsets.push(n) });
  void task.catch(() => {});
  await vi.waitFor(() => expect(offsets).toContain(65536));
  await server.close();
  stopped = true;
  await vi.waitFor(() => expect(session.row().connected).toBe(false));
  release();
  await new Promise(resolve => setImmediate(resolve));
  if (action === "cancel") controller.abort();
  else await fleet.remove(key);
  await expect(task).rejects.toMatchObject({ code: "CANCELLED" });
  expect(service.project(p.id).assets).toHaveLength(0);
});

it("keeps two workstations independent, replays missed events and scrubs a revoked pairing", async () => {
  const a = await studio(), b = await studio();
  const first = await listen(a, { name: "笔记本" }), second = await listen(b, { name: "台式机" });
  const secrets = memory();
  const event = vi.fn();
  const fleet = new Fleet(transport, secrets, event);
  let resumed: Fleet | undefined;
  onTestFinished(async () => { await fleet.stop(); await resumed?.stop(); await first.close(); await second.close(); });
  await a.createProject({ name: "公路" });
  const p = await b.createProject({ name: "展览" });
  await fleet.add(JSON.stringify(first.invite("viewer")), "手机");
  await fleet.add(JSON.stringify(second.invite("operator")), "手机");
  await vi.waitFor(() => expect(fleet.get().map(h => h.library.rows[0]?.name)).toEqual(["公路", "展览"]));
  const [one, two] = fleet.get();
  expect(one.role).toBe("viewer");
  expect(two.role).toBe("operator");
  await expect(fleet.session(one.key).call("chat.ask", { project: p.id, version: p.version,
    prompt: { mode: "edit", text: "禁止" } })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  fleet.session(two.key).library.select(p.id);
  await vi.waitFor(() => expect(fleet.get()[1].library.project?.id).toBe(p.id));
  expect(fleet.get()[0].library.project).toBeUndefined();
  await fleet.stop();
  expect((await secrets.all()).every(h => h.seq > 0)).toBe(true);
  b.decide(p.id, p.version, "revise", "需要调整节奏");
  event.mockClear();
  resumed = new Fleet(transport, secrets, event);
  await resumed.restore();
  await vi.waitFor(() => expect(event).toHaveBeenCalledWith(two.key, expect.objectContaining({ kind: "review" })));
  expect(event).toHaveBeenCalledTimes(1);
  await resumed.session(two.key).call("review.decide", { project: p.id, version: p.version, choice: "accept" });
  const records = await secrets.all();
  expect(JSON.stringify(resumed.get())).not.toContain(records[0].access.token);
  const local = await import("@ave/client-sdk").then(sdk => sdk.connect(first.owner, transport));
  await local.call("device.revoke", { device: records[0].device });
  local.close();
  await vi.waitFor(async () => expect(await secrets.all()).toHaveLength(1));
  expect(resumed.get()).toHaveLength(1);
  expect(resumed.get()[0].name).toBe("台式机");
});

it("lets a paired operator create a project, browse chats and explicitly switch", async () => {
  const service = await studio();
  const server = await listen(service);
  const fleet = new Fleet(transport, memory(), vi.fn());
  onTestFinished(async () => { await fleet.stop(); await server.close(); });
  const key = await fleet.add(JSON.stringify(server.invite("operator")), "手机");
  const session = fleet.session(key);
  const p = await session.call("project.create", { name: "手机项目" });
  const next = await session.call("branch.fork", {
    project: p.id, version: p.version, name: "修改开场", fresh: true,
  });
  const view = await session.call("project.get", { project: p.id });
  expect(view.branches).toHaveLength(2);
  expect(view.activeBranch).toBe(next.activeBranch);
  expect(view.activeBranch).not.toBe(p.activeBranch);
  await session.call("branch.switch", { project: p.id, version: view.version, branch: p.activeBranch });
  expect(service.project(p.id).activeBranch).toBe(p.activeBranch);
});
