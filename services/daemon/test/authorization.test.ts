import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Role } from "@ave/contracts";
import { dispatcher } from "../src/rpc.js";
import type { Studio } from "../src/studio.js";
import baseline from "../../../conformance/v2/access.json";

const denied = { code: "PERMISSION_DENIED" };
describe("Daemon permission boundary", () => {
  const service = vi.fn(() => { throw new Error("Unexpected dispatch"); });
  const studio = new Proxy({} as Studio, { get: service });
  const dispatch = dispatcher(studio, { revoke: service, invite: service, phones: service });
  for (const role of ["viewer", "operator", "owner"] as Role[]) {
    it("denies all unauthorized calls before parsing or dispatching for " + role, async () => {
      const actor = { role, device: randomUUID() };
      const blocked = ["__proto__", "constructor", "video.v1.create_invitation",
        ...(role === "owner" ? baseline.pairedOnly : baseline.owner),
        ...(role === "viewer" ? baseline.operator : [])];
      for (const name of blocked)
        await expect(dispatch(actor, name, null, new Uint8Array([12])), name).rejects.toMatchObject(denied);
      expect(service).not.toHaveBeenCalled();
    });
  }
  it("blocks operator model selection and unadvertised binary bodies", async () => {
    const actor = { role: "operator" as const, device: randomUUID() };
    await expect(dispatch(actor, "chat.ask", { project: randomUUID(), version: 1,
      prompt: { text: "越权", mode: "edit", model: "cloud/x" } }, new Uint8Array())).rejects.toMatchObject(denied);
    await expect(dispatch(actor, "project.list", {}, new Uint8Array([1]))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(service).not.toHaveBeenCalled();
  });
});
