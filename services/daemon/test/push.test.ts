import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openNotice, type Sealed } from "@ave/protocol";
import { type Subscription } from "@ave/contracts";
import { studio } from "./fixture.js";
import { dispatcher } from "../src/rpc.js";
import { testClip } from "./media-fixture.js";

it("routes only authorized project notices and removes a revoked device's secret", async () => {
  const vault = new Map<string, Subscription>(), sent: Sealed[] = [];
  const s = await studio({ push: {
    async store(id, value) { if (value) vault.set(id, value); else vault.delete(id); },
    async read(id) { return vault.get(id); },
    async deliver(_to, encrypted) { sent.push(encrypted); return true; },
  } });
  const invite = s.devices.invite("viewer");
  const phone = s.devices.authenticate({ type: "auth", token: randomBytes(32).toString("hex"), afterSeq: 0,
    pair: { ticket: invite.ticket, name: "掌上" } });
  const call = dispatcher(s, { invite: vi.fn(), revoke: vi.fn(), phones: () => 1 });
  const sub = { to: "ExpoPushToken[offline-test-only]", platform: "android", key: randomBytes(32).toString("hex") };
  await expect(call(phone, "notification.subscribe", { ...sub, device: "other" }, new Uint8Array()))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await call(phone, "notification.subscribe", sub, new Uint8Array());
  const project = await s.createProject({ name: "私密项目" });
  const p = await s.importFile(project.id, project.version, await testClip(s.root));
  const first = s.exportFilm(p.id, p.version, { format: "h264" });
  await vi.waitFor(() => expect(sent.length).toBe(1));
  expect(openNotice(sub.key, sent[0], 0)).toMatchObject({ title: "私密项目", body: "导出成片 · 等待导出审批" });
  expect(JSON.stringify(sent)).not.toContain("私密项目");
  expect(JSON.stringify(s.events(0))).not.toContain(sub.to);
  await s.notifications(p.id, p.version, false);
  s.cancel(first.id);
  await s.push.drain();
  expect(sent).toHaveLength(1);
  s.devices.revoke(phone.device);
  await s.push.drain();
  expect(vault.size).toBe(0);
  await expect(call(phone, "notification.subscribe", sub, new Uint8Array())).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
});
