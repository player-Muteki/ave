import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { it, expect, onTestFinished, vi } from "vitest";
import type { Socket } from "@ave/client-sdk";
import { nativeSnapshot, studio } from "../../../services/daemon/test/fixture.js";
import { listen } from "../../../services/daemon/src/network.js";
import { startRelay } from "../../../services/daemon/test/relay-fixture.js";
import { Fleet } from "../src/fleet.js";

const until = (test: () => void) => vi.waitFor(test, { timeout: 12_000 });

it("reviews a native project and its candidate over the real Rust relay without plaintext leakage", async () => {
  const relay = await startRelay();
  const service = await studio();
  const server = await listen(service, { relay });
  const created = await service.native.create({ name: "远程原生审片", snapshot: nativeSnapshot() });
  const project = created.project;
  const invitation = server.invite("operator");
  const sensitive = [
    invitation.ticket, project.name, project.id, "native.project.get", "native.candidate.list", "随身审片",
  ];
  const packets: Buffer[] = [];
  let leaked = false;
  const check = (chunk: Buffer) => {
    packets.push(chunk);
    if (sensitive.some(value => chunk.includes(value))) leaked = true;
  };
  const fleet = new Fleet({
    random: n => randomBytes(n),
    socket(url) {
      const socket = new WebSocket(url);
      const send = socket.send.bind(socket);
      socket.send = bytes => { check(Buffer.from(bytes)); send(bytes); };
      socket.on("message", bytes => check(Buffer.from(bytes as ArrayBuffer)));
      return socket as unknown as Socket;
    },
  }, { async write() {}, async all() { return []; }, async remove() {} }, () => {});
  onTestFinished(async () => { await fleet.stop(); await server.close(); });
  await until(() => expect(server.relayReady).toBe(true));
  const key = await fleet.add(JSON.stringify(invitation), "随身审片");
  const session = fleet.session(key);
  expect((await session.listNativeProjects()).map(item => item.id)).toEqual([project.id]);
  await session.native.select(project.id);
  await until(() => expect(session.row().native.project?.id).toBe(project.id));

  const { candidate } = await service.native.createCandidate(project.id, project.version, "中继候选");
  await until(() => expect(session.row().native.candidates.some(item => item.id === candidate.id)).toBe(true));
  expect(packets.length).toBeGreaterThan(20);
  expect(Buffer.concat(packets).includes(project.name)).toBe(false);
  expect(leaked).toBe(false);
}, 120_000);
