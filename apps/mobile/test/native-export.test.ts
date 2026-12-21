/**
 * Mobile native-export correctness slice.
 *
 * The phone must offer exactly the export formats the v3 contract supports,
 * send a stable idempotency key with each request, and write controlled
 * downloads to an app-owned destination instead of discarding the bytes.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NativeExportFormatSchema } from "@ave/contracts";
import {
  NATIVE_EXPORT_FORMATS, Session, nativeExportRenewalAttempt, nativeExportRequestId,
  type NativeExportDestination, type Saved,
} from "../src/fleet.js";

describe("native export formats match the contract", () => {
  it("offers exactly the formats the v3 contract supports, png included", () => {
    expect([...NATIVE_EXPORT_FORMATS]).toEqual([...NativeExportFormatSchema.options]);
    expect(NATIVE_EXPORT_FORMATS).toContain("png");
    expect(NATIVE_EXPORT_FORMATS).toContain("hevc");
    expect(NATIVE_EXPORT_FORMATS).toContain("prores");
    expect(NATIVE_EXPORT_FORMATS).toContain("wav");
    expect(NATIVE_EXPORT_FORMATS).toContain("flac");
  });
});

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REVISION = "22222222-2222-4222-8222-222222222222";

function stubSession(
  role: "viewer" | "operator",
  exchange?: (method: string, params: { offset: number; length: number }) => Promise<unknown>,
) {
  const saved = {
    name: "手机", role, device: "device-1", seq: 0, noticeKey: "n".repeat(64), subscribed: false,
    access: { protocol: 4, key: "k".repeat(64), urls: ["ws://127.0.0.1:1/ave"], token: "t".repeat(64) },
  } as unknown as Saved;
  const session = new Session(saved, {} as never,
    { all: async () => [], write: async () => {}, remove: async () => {} },
    () => {}, () => {}, () => {});
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  (session as unknown as { client: unknown }).client = {
    connected: true,
    call: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      return { digest: "d".repeat(64) };
    },
    exchange: exchange ?? (async () => { throw new Error("unexpected exchange"); }),
  };
  return { session, sent };
}

describe("native export requests carry a stable idempotency key", () => {
  it("derives the same requestId for the same logical request and a different one when params change", () => {
    const base = { project: PROJECT, revision: REVISION, format: "h264" as const };
    expect(nativeExportRequestId(base)).toBe(nativeExportRequestId({ ...base }));
    expect(nativeExportRequestId(base)).not.toBe(nativeExportRequestId({ ...base, format: "png" }));
    expect(nativeExportRequestId(base)).not.toBe(nativeExportRequestId({ ...base, revision: "33333333-3333-4333-8333-333333333333" }));
    expect(nativeExportRequestId(base)).not.toBe(nativeExportRequestId({ ...base, burnCaptions: true }));
    expect(nativeExportRequestId(base).length).toBeLessThanOrEqual(128);
    expect(nativeExportRequestId(base).length).toBeGreaterThan(0);
  });

  it("derives a deterministic new id only for an explicit renewal", () => {
    const base = { project: PROJECT, revision: REVISION, format: "png" as const };
    const renewal = { ...base, attempt: "a".repeat(64) };
    expect(nativeExportRequestId(renewal)).toBe(nativeExportRequestId({ ...renewal }));
    expect(nativeExportRequestId(renewal)).not.toBe(nativeExportRequestId(base));
    expect(nativeExportRequestId(renewal)).not.toBe(nativeExportRequestId({
      ...renewal, attempt: "b".repeat(64),
    }));
  });

  it("uses only the newest listed terminal request as a renewal attempt", () => {
    const entries = [
      { revision: REVISION, state: "pending", digest: "pending" },
      { revision: REVISION, state: "expired", digest: "newest-terminal" },
      { revision: REVISION, state: "refused", digest: "older-terminal" },
      { revision: "33333333-3333-4333-8333-333333333333", state: "expired", digest: "other-revision" },
      { revision: REVISION, state: "approved", digest: "approved" },
    ];
    expect(nativeExportRenewalAttempt(entries, REVISION)).toBe("newest-terminal");
    expect(nativeExportRenewalAttempt(entries, "33333333-3333-4333-8333-333333333333")).toBe("other-revision");
    expect(nativeExportRenewalAttempt(entries.slice(0, 1), REVISION)).toBeUndefined();
    expect(nativeExportRenewalAttempt(entries.slice(4), REVISION)).toBeUndefined();
  });

  it("renews time-expired pending or approved requests but never live ones", () => {
    const now = Date.now();
    const entry = (state: string, digest: string, expiresAt: number) =>
      ({ revision: REVISION, state, digest, expiresAt });
    expect(nativeExportRenewalAttempt([entry("pending", "pending-old", now - 1)], REVISION))
      .toBe("pending-old");
    expect(nativeExportRenewalAttempt([entry("approved", "approved-old", now - 1)], REVISION))
      .toBe("approved-old");
    expect(nativeExportRenewalAttempt([entry("pending", "pending-live", now + 60_000)], REVISION))
      .toBeUndefined();
    expect(nativeExportRenewalAttempt([entry("approved", "approved-live", now + 60_000)], REVISION))
      .toBeUndefined();
  });

  it("sends the same requestId on a retry, so the daemon can deduplicate it", async () => {
    const { session, sent } = stubSession("operator");
    await session.requestNativeExport(PROJECT, REVISION, "png");
    await session.requestNativeExport(PROJECT, REVISION, "png");
    expect(sent).toHaveLength(2);
    for (const entry of sent) {
      expect(entry.method).toBe("native.export.request");
      expect(entry.params.project).toBe(PROJECT);
      expect(entry.params.revision).toBe(REVISION);
      expect(entry.params.format).toBe("png");
    }
    const first = sent[0]!.params.requestId;
    expect(typeof first).toBe("string");
    expect(sent[1]!.params.requestId).toBe(first);
    expect(first).toBe(nativeExportRequestId({ project: PROJECT, revision: REVISION, format: "png" }));
  });

  it("reuses one deterministic renewal id derived from the previous approval", async () => {
    const { session, sent } = stubSession("operator");
    const attempt = "a".repeat(64);
    await session.requestNativeExport(PROJECT, REVISION, "png", undefined, attempt);
    await session.requestNativeExport(PROJECT, REVISION, "png", undefined, attempt);
    expect(sent).toHaveLength(2);
    const first = sent[0]!.params.requestId;
    expect(sent[1]!.params.requestId).toBe(first);
    expect(first).toBe(nativeExportRequestId({ project: PROJECT, revision: REVISION, format: "png", attempt }));
    expect(first).not.toBe(nativeExportRequestId({ project: PROJECT, revision: REVISION, format: "png" }));
  });

  it("a viewer request is refused before anything is sent", async () => {
    const { session, sent } = stubSession("viewer");
    // callNative refuses synchronously; the async wrapper turns that into a rejection.
    await expect(async () => session.requestNativeExport(PROJECT, REVISION, "h264"))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(sent).toHaveLength(0);
  });
});

describe("controlled download writes to an app-owned destination", () => {
  const payload = Buffer.from("native-export-payload-for-phone");
  const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const DIGEST = hash(payload);
  const blob = { sha256: DIGEST, bytes: String(payload.length), mediaType: "video/mp4" };

  function exchangeFor(corruptFrom?: number) {
    return async (_method: string, params: { project: string; digest: string; offset: number; length: number }) => {
      const raw = payload.subarray(params.offset, params.offset + Math.min(params.length, 8));
      const body = corruptFrom !== undefined && params.offset >= corruptFrom
        ? Buffer.from(raw.map(byte => byte ^ 0xff)) : Buffer.from(raw);
      return {
        result: {
          project: params.project, digest: params.digest, revision: REVISION,
          offset: params.offset, length: body.length, sha256: hash(body), blob,
        },
        body,
      };
    };
  }

  function memoryDestination() {
    const files = new Map<string, Buffer>();
    const events: string[] = [];
    const destination: NativeExportDestination = {
      open: ({ digest }) => {
        events.push("open");
        let chunks: Buffer[] = [];
        return {
          write: async chunk => { chunks.push(Buffer.from(chunk)); },
          commit: async delivery => {
            events.push("commit");
            files.set(digest, Buffer.concat(chunks));
            return "已保存 · " + delivery.blob.sha256.slice(0, 12);
          },
          abort: async () => { events.push("abort"); chunks = []; },
        };
      },
    };
    return { destination, files, events };
  }

  it("writes every byte to the destination and publishes only after verification", async () => {
    const { session } = stubSession("operator", exchangeFor());
    const { destination, files, events } = memoryDestination();
    const message = await session.downloadNative(PROJECT, DIGEST, destination, { chunkSize: 8 });
    expect(events).toEqual(["open", "commit"]);
    expect(files.get(DIGEST)).toEqual(payload);
    expect(message).toContain("已保存");
  });

  it("aborts the destination when verification fails and publishes nothing", async () => {
    const { session } = stubSession("operator", exchangeFor(8));
    const { destination, files, events } = memoryDestination();
    await expect(session.downloadNative(PROJECT, DIGEST, destination, { chunkSize: 8 }))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    expect(events).toEqual(["open", "abort"]);
    expect(files.size).toBe(0);
  });

  it("a viewer is refused before the destination is opened", async () => {
    const { session } = stubSession("viewer", exchangeFor());
    const { destination, events } = memoryDestination();
    await expect(async () => session.downloadNative(PROJECT, DIGEST, destination))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(events).toEqual([]);
  });

  it("lists persistent export state through the role-gated native call", async () => {
    const { session, sent } = stubSession("operator");
    await session.listNativeExports(PROJECT, 0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("native.export.list");
    expect(sent[0]!.params).toMatchObject({ project: PROJECT, offset: 0 });
  });

  it("a viewer cannot list exports", async () => {
    const { session, sent } = stubSession("viewer");
    await expect(async () => session.listNativeExports(PROJECT)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(sent).toHaveLength(0);
  });
});
