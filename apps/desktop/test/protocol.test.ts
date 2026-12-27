import { describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import type { Connection } from "@ave/client-sdk";
import { serveNativePreview, route, loginDestination } from "../src/protocol.js";

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const contents = Buffer.alloc(600_000, "abcdefghij");
const blob = { sha256: hash(contents), bytes: String(contents.length), mediaType: "video/mp4" };
const previewProject = randomUUID();
const previewId = randomUUID();
const previewRevision = randomUUID();
const previewUrl = "ave://studio/native-preview/" + encodeURIComponent(JSON.stringify({
  project: previewProject, id: previewId,
}));
function previewClient(revision: () => string = () => previewRevision) {
  return {
    async exchange(method: string, params: any) {
      expect(method).toBe("native.preview.download");
      expect(params.project).toBe(previewProject);
      expect(params.id).toBe(previewId);
      expect(params.length).toBeLessThanOrEqual(262_144);
      const body = contents.subarray(params.offset, params.offset + params.length);
      return { body, result: {
        project: previewProject, id: previewId, revision: revision(),
        offset: params.offset, length: body.length, sha256: hash(body), blob,
      } };
    },
  } as Connection;
}

describe("desktop native preview streams", () => {
  it.each([
    ["bytes=56-61", "56-61"], ["bytes=-3", "599997-599999"],
    ["bytes=500-", "500-599999"], ["bytes=599990-610000", "599990-599999"],
  ])("seeks in one or more verified chunks %s", async (range, span) => {
    const response = await serveNativePreview(new Request(previewUrl, { headers: { range } }), previewClient());
    expect(response.status).toBe(206);
    expect(response.headers.get("ETag")).toBe('"' + blob.sha256 + '"');
    expect(response.headers.get("Content-Range")).toBe("bytes " + span + "/600000");
    const [start, end] = span.split("-").map(Number);
    expect(Buffer.from(await response.arrayBuffer()).equals(contents.subarray(start, end + 1))).toBe(true);
  });

  it("rejects malformed multi-range and out-of-bounds requests", async () => {
    for (const range of ["bytes=0-1,3-4", "bytes=0--", "bytes=600000-", "bytes=8-1", "bytes=-0"]) {
      const response = await serveNativePreview(new Request(previewUrl, { headers: { range } }), previewClient());
      expect(response.status).toBe(416);
      expect(response.headers.get("Content-Range")).toBe("bytes */600000");
    }
  });

  it("keeps a full preview byte exact and rejects a revision change mid-stream", async () => {
    const response = await serveNativePreview(new Request(previewUrl), previewClient());
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(blob.bytes);
    expect(hash(new Uint8Array(await response.arrayBuffer()))).toBe(blob.sha256);

    let calls = 0;
    const changed = previewClient(() => ++calls === 1 ? previewRevision : randomUUID());
    const stale = await serveNativePreview(new Request(previewUrl), changed);
    await expect(stale.arrayBuffer()).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });
});

describe("desktop static routes", () => {
  it("does not serve arbitrary files, legacy screens or arbitrary login URLs", () => {
    expect(route("ave://studio/index.html")?.file).toBe("index.html");
    expect(route("ave://studio/index.html")?.policy).toContain("frame-src 'none'");
    for (const path of ["cut.html", "cut.js", "legacy.js"])
      expect(route("ave://cut/" + path)).toBeNull();
    for (const invalid of [
      "ave://studio/.env", "ave://cut/..%2F.secrets.js", "ave://studio/app.js.map",
      "ave://studio/preload.cjs", "ave://studio:234/index.html", "ave://cut/node_modules/ws/index.js",
      "ave://x/index.html", "file:///etc/passwd",
    ]) expect(route(invalid)).toBe(null);
    expect(loginDestination("https://auth.openai.com/oauth/authorize?state=123")).toBeTruthy();
    for (const url of [
      "http://auth.openai.com", "https://auth.openai.com.example.org", "file:///tmp/a",
      "https://auth.openai.com@other.com/",
    ]) expect(loginDestination(url)).toBeNull();
  });
});
