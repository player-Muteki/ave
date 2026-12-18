/**
 * P7: protocol version negotiation.
 *
 * The plan requires the old client version negotiation to be completed before
 * the legacy write entries are retired. A client that declares nothing is
 * version 2, so every existing client keeps working without a change; a client
 * that declares version 3 reaches the native surface as well.
 */
import { describe, expect, it } from "vitest";
import { AuthSchema, ResponseSchema, isMethod, isNativeMethod, operations } from "@ave/contracts";

describe("the handshake declares a protocol", () => {
  it("accepts a handshake that declares version 3", () => {
    const parsed = AuthSchema.safeParse({
      type: "auth", token: "a".repeat(64), afterSeq: 0, protocol: 3,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data!.protocol).toBe(3);
  });

  it("accepts a handshake that declares version 2", () => {
    const parsed = AuthSchema.safeParse({
      type: "auth", token: "a".repeat(64), afterSeq: 0, protocol: 2,
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts a handshake that declares nothing, which is every existing client", () => {
    const parsed = AuthSchema.safeParse({
      type: "auth", token: "a".repeat(64), afterSeq: 0,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data!.protocol).toBeUndefined();
  });

  it("refuses a protocol it does not speak", () => {
    for (const protocol of [1, 4, 0, -1]) {
      expect(AuthSchema.safeParse({
        type: "auth", token: "a".repeat(64), afterSeq: 0, protocol,
      }).success, `protocol ${protocol}`).toBe(false);
    }
  });

  it("refuses a handshake with an unknown field", () => {
    expect(AuthSchema.safeParse({
      type: "auth", token: "a".repeat(64), afterSeq: 0, role: "owner",
    }).success).toBe(false);
  });
});

describe("the ready message names the settled protocol", () => {
  it("carries the protocol back", () => {
    const parsed = ResponseSchema.safeParse({
      type: "ready", role: "owner", device: "00000000-0000-4000-8000-000000000000",
      latest: 0, protocol: 3,
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses a ready message without a protocol", () => {
    expect(ResponseSchema.safeParse({
      type: "ready", role: "owner", device: "00000000-0000-4000-8000-000000000000", latest: 0,
    }).success).toBe(false);
  });
});

describe("a method belongs to exactly one protocol", () => {
  it("no native method is a version 2 method", () => {
    for (const name of ["native.project.get", "native.export.request", "native.interchange"]) {
      expect(isNativeMethod(name), name).toBe(true);
      expect(isMethod(name), name).toBe(false);
      expect(Object.hasOwn(operations, name), name).toBe(false);
    }
  });

  it("no version 2 method is a native method", () => {
    for (const name of ["project.run", "cut.save", "job.export", "job.document"]) {
      expect(isMethod(name), name).toBe(true);
      expect(isNativeMethod(name), name).toBe(false);
    }
  });
});
