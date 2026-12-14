import { join } from "node:path";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { it, expect } from "vitest";
import { ContentAddressedStore, sha256File } from "@ave/cas";
import { studio } from "./fixture.js";
import { binaries, run } from "../src/process.js";
import { mediaType, parseProbe, probe } from "../src/media.js";

it("uses the primary tile grid and applies portrait rotation after assembly", () => {
  const tile = (index: number) => ({ index, codec_type: "video", codec_name: "hevc",
    width: 128, height: 112, nb_frames: "1", side_data_list: [{ rotation: -90 }] });
  const parsed = parseProbe({
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
    streams: [{ index: 0, codec_type: "video", width: 64, height: 48 }, tile(1), tile(2)],
    stream_groups: [
      { index: 0, type: "Tile Grid", components: [{ width: 64, height: 48 }] },
      { index: 1, type: "Tile Grid", disposition: { default: 1 }, components: [
        { width: 250, height: 108, subcomponents: [{ stream_index: 1 }, { stream_index: 2 }] },
      ] },
    ],
  });
  expect(parsed).toMatchObject({ grid: { index: 1, transform: "transpose=clock" },
    info: { width: 108, height: 250, rotation: -90, frames: 1 } });
});

it("preserves the phone original and verifies the full-size FilmCraft still across a checkout and restart", async () => {
  const s = await studio();
  // A phone picker may transcode a picture while preserving its original HEIC file name.
  const path = join(s.root, "IMG_0082.HEIC");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x240",
    "-frames:v", "1", "-threads", "1", "-c:v", "mjpeg", "-f", "image2", "-update", "1", path]);
  const original = await sha256File(path);
  const empty = await s.createProject({ name: "相册补传", width: 160, height: 240, fps: 24 });
  const p = await s.importFile(empty.id, empty.version, path);
  const [asset] = p.assets;
  expect(asset).toMatchObject({ name: "IMG_0082.HEIC", source: { sha256: original, mediaType: "image/jpeg" },
    info: { width: 160, height: 240, frames: 1 }, editSource: { mediaType: "image/png" } });
  expect(p.timeline.frames).toBeGreaterThan(1);
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const edit = asset.editSource!;
  expect(edit.sha256).not.toEqual(original);
  const target = { kind: "source" as const, project: p.id, revision: p.revision, asset: asset.id };
  const read = (role: "owner" | "operator", rendition?: "edit") => s.transfers.read(
    { role, device: "test" }, { target: { ...target, rendition }, offset: 0, length: 8 });
  expect((await read("owner")).value.blob.sha256).toBe(original);
  expect((await read("owner", "edit")).body).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
  await expect(read("operator", "edit")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const frame = await s.renderFrame(p.id, p.revision, 1);
  const cut = await s.enterCut(p.id, p.version, "web");
  expect(cut.media[0]).toMatchObject({ asset: asset.id, source: edit, file: asset.id + ".png" });
  const saved = await s.saveCut({ project: p.id, version: p.version, lease: cut.id, cursor: cut.cursor, leave: true },
    await readFile(s.cut.document(cut.id)));
  await s.close();
  const resumed = await studio({ root: s.root });
  const current = resumed.project(saved.id);
  expect(current.assets).toEqual(p.assets);
  expect(await resumed.renderFrame(p.id, current.revision, 1)).toEqual(frame);
  expect(await sha256File(path)).toBe(original);
  const proxy = await resumed.waitForJob((await resumed.proxy(p.id, current.version, asset.id)).id);
  expect(proxy).toMatchObject({ status: "succeeded", result: { blob: { mediaType: "image/jpeg" } } });
  await unlink(cas.pathFor(edit));
  await expect(resumed.observe(p.id, current.revision, { kind: "frames", frames: [0], asset: asset.id }))
    .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  await expect(resumed.renderFrame(p.id, current.revision, 1)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect(await cas.verifyBlob(asset.source)).toBe(true);
});

it("bakes a camera JPEG orientation once and removes private EXIF from the edit, model sheet and phone proxy", async () => {
  const s = await studio();
  const file = join(s.root, "portrait.jpg");
  const jpeg = await run(binaries.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144",
    "-frames:v", "1", "-threads", "1", "-c:v", "mjpeg", "-f", "image2pipe", "-"]);
  const marker = Buffer.from("AVE-private-camera-marker\0");
  // Minimal little-endian TIFF IFD. ImageDescription is at byte 38, Orientation is 6 (90° CW).
  const exif = Buffer.from("45786966000049492a000800000002000e010200000000002600000012010300010000000600000000000000", "hex");
  exif.writeUInt32LE(marker.length, 20);
  const app1 = Buffer.from([0xff, 0xe1, 0, 0]);
  app1.writeUInt16BE(2 + exif.length + marker.length, 2);
  await writeFile(file, Buffer.concat([jpeg.subarray(0, 2), app1, exif, marker, jpeg.subarray(2)]));
  const original = await sha256File(file);
  const e = await s.createProject({ name: "竖拍" });
  const p = await s.importFile(e.id, e.version, file);
  const [asset] = p.assets;
  expect(asset.info).toMatchObject({ width: 144, height: 256, frames: 1, rotation: -90 });
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const proxy = await s.waitForJob((await s.proxy(p.id, p.version, asset.id)).id);
  for (const ref of [asset.editSource!, proxy.result!.blob]) {
    expect(await probe(cas.pathFor(ref))).toMatchObject({ width: 144, height: 256 });
    expect((await cas.readBytes(ref)).includes(marker)).toBe(false);
  }
  const sheet = await s.observe(p.id, p.revision, { kind: "frames", frames: [0], asset: asset.id });
  expect(sheet.image?.includes(marker)).toBe(false);
  expect(await sha256File(file)).toBe(original);
  expect((await cas.readBytes(asset.source)).includes(marker)).toBe(true);
});

it("identifies phone still containers independently of extension case", () => {
  expect([".HeIc", ".heif", ".AVIF"].map(suffix => mediaType("photo" + suffix)))
    .toEqual(["image/heic", "image/heif", "image/avif"]);
});
