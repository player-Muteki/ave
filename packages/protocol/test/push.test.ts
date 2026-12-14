import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openNotice, sealNotice } from "../src/push.js";

it("seals the lock-screen context separately per phone and rejects tamper, replay and expiry", () => {
  const key = randomBytes(32).toString("hex");
  const note = { title: "剪辑工作台", body: "正在等待导出审批", project: randomUUID(), seq: 41, at: Date.now() };
  const packet = sealNotice(key, note, randomBytes(24));
  expect(JSON.stringify(packet)).not.toContain(note.title);
  expect(JSON.stringify(packet)).not.toContain(note.project);
  expect(openNotice(key, packet, 40)).toEqual(note);
  expect(() => openNotice(key, packet, 41)).toThrow();
  expect(() => openNotice(key, packet, 0, note.at + 3_600_000)).toThrow();
  expect(() => openNotice(randomBytes(32).toString("hex"), packet, 0)).toThrow();
  const other = { ...packet, sealed: (packet.sealed[0] === "0" ? "1" : "0") + packet.sealed.slice(1) };
  expect(() => openNotice(key, other, 0)).toThrow();
});
