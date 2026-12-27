import { randomBytes } from "node:crypto";
import { startRelay } from "./relay-fixture.js";
import { WebSocket } from "ws";
import { it, expect, onTestFinished, vi } from "vitest";
import { connect, pair, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { nativeSnapshot, studio } from "./fixture.js";

it("connects to the real Rust relay outbound, never grants owner access via relay and forwards ciphertext", async () => {
  const url = await startRelay();
  const service = await studio();
  const server = await listen(service, { relay: url });
  const packets: Buffer[] = [];
  const transport = {
    random: (n: number) => randomBytes(n),
    socket: (url: string) => {
      const socket = new WebSocket(url);
      socket.on("message", bytes => packets.push(Buffer.from(bytes as ArrayBuffer)));
      const send = socket.send.bind(socket);
      socket.send = bytes => { packets.push(Buffer.from(bytes)); send(bytes); };
      return socket as unknown as Socket;
    },
  };
  onTestFinished(() => server.close());
  await vi.waitFor(() => expect(server.relayReady).toBe(true), { timeout: 3000 });
  const ticket = server.invite("operator");
  expect(ticket.urls[0]).toMatch(/\/join\/[a-f0-9]{64}$/);
  const mobile = await pair(ticket, "地铁", transport);
  await vi.waitFor(() => expect(server.relayReady).toBe(true));
  await expect(connect({ ...server.owner, urls: ticket.urls }, transport)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  const created = await service.native.create({ name: "不能流经明文的工程", snapshot: nativeSnapshot() });
  const project = created.project;
  expect(await mobile.call("native.project.get", { project: project.id })).toMatchObject({
    id: project.id, name: project.name, revision: { id: created.head.id },
  });
  const wire = Buffer.concat(packets);
  expect(packets.length).toBeGreaterThan(5);
  for (const data of [
    ticket.ticket, mobile.access.token, server.owner.token, project.name, project.id,
    "native.project.get", "地铁",
  ]) expect(wire.includes(data)).toBe(false);
  mobile.close();
}, 510_000);
