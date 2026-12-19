import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { expect, it, onTestFinished } from "vitest";
import { connect, pair, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { studio } from "./fixture.js";

const transport = {
  random: (count: number) => randomBytes(count),
  socket: (url: string) => new WebSocket(url) as unknown as Socket,
};

it("serves general and native methods on v4 without falling through to legacy methods", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport, { protocol: 4 });
  let viewer: Awaited<ReturnType<typeof pair>> | undefined;
  onTestFinished(async () => { viewer?.close(); owner.close(); await server.close(); });

  expect(await owner.call("native.project.list", {})).toEqual([]);
  expect(await owner.call("workstation.activity", {})).toEqual({ jobs: 0, approvals: 0, turns: 0, phones: 0 });
  expect(await owner.call("device.list", {})).toEqual([]);
  expect(await owner.call("model.catalog", {})).toMatchObject({ models: expect.any(Array) });
  expect(await owner.call("worker.list", {})).toEqual(expect.any(Array));
  await expect(owner.call("project.list", {})).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(owner.call("project.get", { project: crypto.randomUUID() })).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(owner.call("native.migration.execute" as never, {} as never)).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(owner.call("notification.subscribe", null)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  const ticket = await owner.call("device.invite", { role: "viewer" });
  viewer = await pair(ticket, "v4 手机", transport, { protocol: 4 });
  expect(viewer.role).toBe("viewer");
  await expect(viewer.call("model.catalog", {})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(viewer.call("device.list", {})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(viewer.call("workstation.activity", {})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(viewer.call("project.list", {})).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  expect(await viewer.call("notification.subscribe", null)).toBeNull();
  expect(await owner.call("workstation.activity", {})).toMatchObject({ phones: 1 });
  const [device] = await owner.call("device.list", {});
  expect(device).toMatchObject({ name: "v4 手机", role: "viewer" });
  await owner.call("device.revoke", { device: device.id });
  expect(await owner.call("device.list", {})).toEqual([]);
}, 30_000);

it("refuses version 2 and version 3 handshakes instead of enabling a legacy fallback", async () => {
  const service = await studio();
  const server = await listen(service);
  onTestFinished(() => server.close());
  expect(server.owner.protocol).toBe(4);
  for (const protocol of [2, 3]) {
    await expect(connect(server.owner, transport, { protocol } as never)).rejects.toMatchObject({
      code: "SCHEMA_UNSUPPORTED",
    });
  }
}, 30_000);
