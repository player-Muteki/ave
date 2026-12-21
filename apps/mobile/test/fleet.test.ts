import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { expect, it, vi, onTestFinished } from "vitest";
import { connect, type Socket } from "@ave/client-sdk";
import { nativeSnapshot, studio } from "../../../services/daemon/test/fixture.js";
import { listen } from "../../../services/daemon/src/network.js";
import { Fleet, type Saved, type Secrets } from "../src/fleet.js";

const transport = {
  random: (n: number) => randomBytes(n),
  socket: (url: string) => new WebSocket(url) as unknown as Socket,
};
function memory(): Secrets {
  const hosts = new Map<string, Saved>();
  return {
    async all() { return structuredClone([...hosts.values()]); },
    async write(value) { hosts.set(value.access.key, structuredClone(value)); },
    async remove(key) { hosts.delete(key); },
  };
}

it("keeps two native workstations independent, replays missed events and scrubs a revoked pairing", async () => {
  const a = await studio(), b = await studio();
  const first = await listen(a, { name: "笔记本" }), second = await listen(b, { name: "台式机" });
  const secrets = memory();
  const event = vi.fn();
  const fleet = new Fleet(transport, secrets, event);
  let resumed: Fleet | undefined;
  onTestFinished(async () => {
    await fleet.stop(); await resumed?.stop(); await first.close(); await second.close();
  });
  await a.native.create({ name: "公路", snapshot: nativeSnapshot() });
  const created = await b.native.create({ name: "展览", snapshot: nativeSnapshot() });
  const project = created.project;
  const oneKey = await fleet.add(JSON.stringify(first.invite("viewer")), "手机");
  const twoKey = await fleet.add(JSON.stringify(second.invite("operator")), "手机");
  expect((await fleet.session(oneKey).listNativeProjects()).map(item => item.name)).toEqual(["公路"]);
  expect((await fleet.session(twoKey).listNativeProjects()).map(item => item.name)).toEqual(["展览"]);
  const [one, two] = fleet.get();
  expect(one.role).toBe("viewer");
  expect(two.role).toBe("operator");

  await fleet.session(twoKey).native.select(project.id);
  await vi.waitFor(() => expect(fleet.get()[1].native.project?.id).toBe(project.id));
  expect(fleet.get()[0].native.project).toBeUndefined();
  await fleet.stop();
  expect((await secrets.all()).every(host => host.seq > 0)).toBe(true);

  await b.native.createCandidate(project.id, project.version, "离线时建立的候选");
  event.mockClear();
  resumed = new Fleet(transport, secrets, event);
  await resumed.restore();
  await vi.waitFor(() => expect(event).toHaveBeenCalledWith(
    twoKey, expect.objectContaining({ kind: "project" }),
  ));
  expect(event).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(resumed.get())).not.toContain((await secrets.all())[0].access.token);

  const records = await secrets.all();
  const revoked = records.find(host => host.access.key === oneKey)!;
  const local = await connect(first.owner, transport);
  await local.call("device.revoke", { device: revoked.device });
  local.close();
  await vi.waitFor(async () => expect(await secrets.all()).toHaveLength(1));
  expect(resumed.get()).toHaveLength(1);
  expect(resumed.get()[0].key).toBe(twoKey);
  expect(resumed.get()[0].name).toBe("台式机");
});
