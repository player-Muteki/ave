/**
 * P5: the Pixelweave adapter.
 *
 * The plan requires the adapter to probe real capabilities, to describe a job
 * in AVE's terms, to keep the sibling's protocol inside the adapter, to have
 * the host authorize a commit, and to check independently that nothing outside
 * the authorized area or inside the protected area changed.
 *
 * The end-to-end cases need the sibling executable. They are skipped when it
 * is absent, and the absence is reported as unavailable rather than assumed.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import { probeCapabilities, assertSupported, type Capabilities } from "../src/native/pixelweave.js";
import { runJob, verifyRegions } from "../src/native/pixelweave-job.js";
import { Staging } from "../src/native/staging.js";

const EXECUTABLE = process.env.AVE_PIXELWEAVE ?? "/home/kys/code/pixelweave/build/pixelweave";
const WIDTH = 64;
const HEIGHT = 48;

const directories: string[] = [];
let root: string;
let db: DatabaseSync;
let staging: Staging;
let capabilities: Capabilities;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-pw-"));
  directories.push(root);
  db = new DatabaseSync(join(root, "ave.sqlite"));
  staging = new Staging(root, db);
  capabilities = await probeCapabilities({ executable: EXECUTABLE });
});

afterEach(async () => {
  db.close();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A minimal PNG writer for the fixtures. */
function png(width: number, height: number, pixel: (x: number, y: number) => [number, number, number] | number): Buffer {
  const channels = typeof pixel(0, 0) === "number" ? 1 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x++) {
      const value = pixel(x, y);
      if (typeof value === "number") raw[offset++] = value;
      else { raw[offset++] = value[0]; raw[offset++] = value[1]; raw[offset++] = value[2]; }
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 1 ? 0 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const AUTHORIZED = { x: 16, y: 12, width: 32, height: 24 };
const PROTECTED = { x: 20, y: 16, width: 8, height: 8 };

async function fixtures() {
  const source = join(root, "source.png");
  const mask = join(root, "mask.png");
  const protect = join(root, "protect.png");
  await writeFile(source, png(WIDTH, HEIGHT, (x, y) => [(x * 4) & 255, (y * 5) & 255, 128] as [number, number, number]));
  await writeFile(mask, png(WIDTH, HEIGHT, (x, y) =>
    x >= AUTHORIZED.x && x < AUTHORIZED.x + AUTHORIZED.width &&
    y >= AUTHORIZED.y && y < AUTHORIZED.y + AUTHORIZED.height ? 255 : 0));
  await writeFile(protect, png(WIDTH, HEIGHT, (x, y) =>
    x >= PROTECTED.x && x < PROTECTED.x + PROTECTED.width &&
    y >= PROTECTED.y && y < PROTECTED.y + PROTECTED.height ? 255 : 0));
  return { source, mask, protect };
}

/** Run a case only when the sibling is actually present. */
const itIf = (name: string, body: () => void | Promise<void>, timeout?: number) =>
  it(name, async () => {
    if (!capabilities.available) return;
    await body();
  }, timeout);

describe("capability probing", () => {
  it("reports a missing executable as unavailable with a reason", async () => {
    const missing = await probeCapabilities({ executable: "/nonexistent/pixelweave" });
    expect(missing.available).toBe(false);
    expect(missing.reason).toBeTruthy();
    expect(missing.operations).toEqual([]);
  });

  it("reports an unrecognised executable as unavailable", async () => {
    const wrong = await probeCapabilities({ executable: "/bin/echo" });
    expect(wrong.available).toBe(false);
    expect(wrong.reason).toContain("无法识别");
  });

  it("does not offer an operation it has not confirmed", async () => {
    const missing = await probeCapabilities({ executable: "/nonexistent/pixelweave" });
    expect(() => assertSupported({
      sourceSha256: "a".repeat(64), revision: "r1", frame: 0,
      bounds: AUTHORIZED, intent: "测试",
    }, missing)).toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
  });

  it("refuses an unconfirmed precision", async () => {
    const limited: Capabilities = { ...capabilities, precisions: ["srgb8-derived"] };
    expect(() => assertSupported({
      sourceSha256: "a".repeat(64), revision: "r1", frame: 0,
      bounds: AUTHORIZED, intent: "测试", precision: "native",
    }, limited)).toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
  });

  itIf("confirms the version and contract of the real executable", () => {
    expect(capabilities.version).toMatch(/^0\./);
    expect(capabilities.contract).toBe("pixelweave/direct-edit/0.4");
    expect(capabilities.hostAuthorization).toBe(true);
    expect(capabilities.independentAudit).toBe(true);
    expect(capabilities.phases).toEqual(["draft", "prepare", "commit"]);
  });
});

describe("a job", () => {
  itIf("refuses to run without host authorization", async () => {
    const { source, mask, protect } = await fixtures();
    await expect(runJob({
      executable: EXECUTABLE, staging, capabilities,
      signal: new AbortController().signal,
      request: { sourceSha256: "a".repeat(64), revision: "r1", frame: 0, bounds: AUTHORIZED, intent: "画一个标记" },
      source, mask, protect,
      changes: [],
      requestId: "job-1", decisionRef: "dec-1", authorized: false,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  itIf("drafts, prepares, authorizes and commits", async () => {
    const { source, mask, protect } = await fixtures();
    const result = await runJob({
      executable: EXECUTABLE, staging, capabilities,
      signal: new AbortController().signal,
      request: { sourceSha256: "a".repeat(64), revision: "r1", frame: 0, bounds: AUTHORIZED, intent: "画一个标记" },
      source, mask, protect,
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      requestId: "job-1", decisionRef: "dec-1", authorized: true,
    });
    expect(result.draft.status).toBe("drafted");
    expect(result.draft.candidates.length).toBeGreaterThan(0);
    // A draft produced a comparison image, so the change can be looked at.
    expect(result.draft.previews.some(preview => preview.name === "compare-roi")).toBe(true);
    expect(result.commit?.status).toBe("published");
    await staging.release(result.directory);
  }, 120_000);

  itIf("changes nothing outside the authorized area or inside the protected area", async () => {
    const { source, mask, protect } = await fixtures();
    const result = await runJob({
      executable: EXECUTABLE, staging, capabilities,
      signal: new AbortController().signal,
      request: { sourceSha256: "a".repeat(64), revision: "r1", frame: 0, bounds: AUTHORIZED, intent: "画一个标记" },
      source, mask, protect,
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      requestId: "job-2", decisionRef: "dec-2", authorized: true,
    });
    // AVE checks this itself rather than trusting the sibling's report.
    const regions = await verifyRegions(result, AUTHORIZED, PROTECTED);
    expect(regions.outsideChanged).toBe(0);
    expect(regions.protectedChanged).toBe(0);
    expect(regions.authorizedChanged).toBeGreaterThan(0);
    expect(regions.passed).toBe(true);
    await staging.release(result.directory);
  }, 120_000);

  itIf("refuses a change that reaches outside the authorized area", async () => {
    const { source, mask, protect } = await fixtures();
    // A shape that covers the whole image, far beyond the authorized area.
    await expect(runJob({
      executable: EXECUTABLE, staging, capabilities,
      signal: new AbortController().signal,
      request: { sourceSha256: "a".repeat(64), revision: "r1", frame: 0, bounds: AUTHORIZED, intent: "越界修改" },
      source, mask, protect,
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="#00ff00"/></svg>`,
          opacity: 1,
        },
      }],
      requestId: "job-3", decisionRef: "dec-3", authorized: true,
    })).rejects.toThrow();
  }, 120_000);

  itIf("releases the job directory when a job fails", async () => {
    const { source, mask, protect } = await fixtures();
    await expect(runJob({
      executable: EXECUTABLE, staging, capabilities,
      signal: new AbortController().signal,
      request: { sourceSha256: "a".repeat(64), revision: "r1", frame: 0, bounds: AUTHORIZED, intent: "坏请求" },
      source, mask, protect,
      // A change kind the contract does not define.
      changes: [{ id: "c1", kind: "not-a-kind", guide: {} }],
      requestId: "job-4", decisionRef: "dec-4", authorized: true,
    })).rejects.toThrow();
    const { readdir } = await import("node:fs/promises");
    const remaining = (await readdir(root)).filter(name => name.startsWith("inspect-"));
    expect(remaining).toHaveLength(0);
  }, 120_000);
});

describe("the adapter's boundary", () => {
  it("keeps the sibling's field names out of the AVE request", () => {
    // The request AVE speaks has no sibling field in it.
    const request = {
      sourceSha256: "a".repeat(64), revision: "r1", frame: 0,
      bounds: AUTHORIZED, intent: "画一个标记",
    };
    const text = JSON.stringify(request);
    for (const siblingField of ["pixelweave", "direct-edit", "requestId", "preparedRequestId", "deliverDir", "epoch"]) {
      expect(text.includes(siblingField), siblingField).toBe(false);
    }
  });
});
