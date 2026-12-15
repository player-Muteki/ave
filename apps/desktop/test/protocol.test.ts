import { describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import type { Connection } from "@ave/client-sdk";
import { serveMedia, route, loginDestination } from "../src/protocol.js";

const id = randomUUID();
const media = "ave://studio/media/" + encodeURIComponent(JSON.stringify({ kind: "job", id }));
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const contents = Buffer.alloc(600_000, "abcdefghij");
const blob = { sha256: hash(contents), bytes: String(contents.length), mediaType: "video/mp4" };
const client = {
  async exchange(method: string, { target, offset, length }: any) {
    expect(method).toBe("download.chunk");
    expect(target).toEqual({ kind: "job", id });
    expect(length).toBeLessThanOrEqual(262_144);
    const body = contents.subarray(offset, offset + length);
    return { body, result: { blob, offset, length: body.length, sha256: hash(body) } };
  },
} as Connection;

describe("desktop media streams", () => {
  it.each([
    ["bytes=56-61", "56-61"], ["bytes=-3", "599997-599999"],
    ["bytes=500-", "500-599999"], ["bytes=599990-610000", "599990-599999"],
  ])("seeks in one or more verified chunks %s", async (range, span) => {
    const response = await serveMedia(new Request(media, { headers: { range } }), client);
    expect(response.status).toBe(206);
    expect(response.headers.get("ETag")).toBe('"' + blob.sha256 + '"');
    expect(response.headers.get("Content-Range")).toBe("bytes " + span + "/600000");
    const [start, end] = span.split("-").map(Number);
    expect(Buffer.from(await response.arrayBuffer()).equals(contents.subarray(start, end + 1))).toBe(true);
  });
  it("rejects malformed multi-range and out-of-bounds requests", async () => {
    for (const range of ["bytes=0-1,3-4", "bytes=0--", "bytes=600000-", "bytes=8-1", "bytes=-0"]) {
      const r = await serveMedia(new Request(media, { headers: { range } }), client);
      expect(r.status).toBe(416);
      expect(r.headers.get("Content-Range")).toBe("bytes */600000");
    }
  });
  it("keeps full-file downloads byte exact", async () => {
    const response = await serveMedia(new Request(media), client);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(blob.bytes);
    expect(hash(new Uint8Array(await response.arrayBuffer()))).toBe(blob.sha256);
  });
  it("does not serve arbitrary files or open arbitrary login URLs", () => {
    expect(route("ave://studio/index.html")?.file).toBe("index.html");
    expect(route("ave://studio/index.html")?.policy).toContain("frame-src 'none'");
    for (const path of ["cut.html", "cut.js", "filmcraft_web_bg.wasm?v=1", "filmcraft_web.js"])
      expect(route("ave://cut/" + path)).toBeNull();
    for (const invalid of ["ave://studio/.env", "ave://cut/..%2F.secrets.js", "ave://studio/app.js.map",
      "ave://studio/preload.cjs", "ave://studio:234/index.html", "ave://cut/node_modules/ws/index.js",
      "ave://x/index.html", "file:///etc/passwd"]) expect(route(invalid)).toBe(null);
    expect(loginDestination("https://auth.openai.com/oauth/authorize?state=123")).toBeTruthy();
    for (const url of ["http://auth.openai.com", "https://auth.openai.com.example.org", "file:///tmp/a",
      "https://auth.openai.com@other.com/"]) expect(loginDestination(url)).toBeNull();
  });
});
