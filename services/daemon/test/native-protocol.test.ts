import { describe, expect, it } from "vitest";
import {
  AccessSchema, AuthSchema, ResponseSchema, isNativeV4Method, nativeV4Operations,
} from "@ave/contracts";

const device = "00000000-0000-4000-8000-000000000000";
const auth = { type: "auth", token: "a".repeat(64), afterSeq: 0, protocol: 4 };
const ready = { type: "ready", role: "owner", device, latest: 0, protocol: 4 };

describe("native-only version 4 handshake", () => {
  it("accepts only an explicit version 4 auth and ready message", () => {
    expect(AuthSchema.parse(auth).protocol).toBe(4);
    expect(ResponseSchema.parse(ready).protocol).toBe(4);
    for (const protocol of [undefined, 1, 2, 3, 5, 0, -1]) {
      expect(AuthSchema.safeParse({ ...auth, protocol }).success, `auth ${protocol}`).toBe(false);
      expect(ResponseSchema.safeParse({ ...ready, protocol }).success, `ready ${protocol}`).toBe(false);
    }
  });

  it("refuses unknown fields and old access or invitation versions", () => {
    expect(AuthSchema.safeParse({ ...auth, role: "owner" }).success).toBe(false);
    const access = { protocol: 4, urls: ["ws://127.0.0.1:4318/ave"], key: "a".repeat(64), token: "b".repeat(64) };
    expect(AccessSchema.safeParse(access).success).toBe(true);
    for (const protocol of [2, 3]) {
      expect(AccessSchema.safeParse({ ...access, protocol }).success).toBe(false);
    }
  });
});

describe("the only method registry is native v4", () => {
  it("serves native and general workstation methods", () => {
    for (const name of ["native.project.get", "native.export.request", "native.interchange", "model.catalog", "device.list"]) {
      expect(isNativeV4Method(name), name).toBe(true);
      expect(Object.hasOwn(nativeV4Operations, name), name).toBe(true);
    }
  });

  it("has no legacy or migration method to fall through to", () => {
    for (const name of [
      "project.run", "project.list", "cut.save", "job.export", "job.document",
      "native.migration.report", "native.migration.execute", "native.migration.history",
    ]) {
      expect(isNativeV4Method(name), name).toBe(false);
      expect(Object.hasOwn(nativeV4Operations, name), name).toBe(false);
    }
  });
});
