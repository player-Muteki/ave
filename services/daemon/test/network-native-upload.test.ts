import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket } from "ws";
import { expect, it, onTestFinished } from "vitest";
import { sha256Bytes } from "@ave/cas";
import { connect, downloadNativePreview, readNativePreviewChunk, uploadNativeMedia, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { binaries } from "../src/runtime.js";
import { studio } from "./fixture.js";

const transport = {
  random: (count: number) => randomBytes(count),
  socket: (url: string) => new WebSocket(url) as unknown as Socket,
};

it("carries only native media chunk bodies over the real version 3 socket", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport);
  onTestFinished(async () => { owner.close(); await server.close(); });

  const file = join(service.root, "socket-upload.wav");
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-threads", "1",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=8000:duration=0.1",
    "-c:a", "pcm_s16le", "-y", file,
  ]);
  const bytes = await readFile(file);
  await expect(owner.exchange("native.media.begin", {
    name: "tone.wav", bytes: bytes.length,
  }, new Uint8Array([1]))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

  const asset = await uploadNativeMedia(owner, {
    name: "tone.wav",
    bytes: bytes.length,
    async read(offset, length) { return bytes.subarray(offset, offset + length); },
  }, "socket-audio", { chunkSize: 7 });
  expect(asset).toMatchObject({
    id: "socket-audio", sha256: sha256Bytes(bytes), bytes: String(bytes.length),
    mediaType: "audio/wav", audioRate: 8000, audioChannels: 1,
  });
  expect(await service.cas.verifyBlob(asset)).toBe(true);
}, 30_000);

it("uploads, creates, reads back and previews a native project over one socket", async () => {
  const service = await studio();
  const server = await listen(service);
  const owner = await connect(server.owner, transport);
  onTestFinished(async () => { owner.close(); await server.close(); });
  const file = join(service.root, "socket-create.mov");
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-threads", "1",
    "-f", "lavfi", "-i", "color=c=green:s=64x48:r=25:d=0.08",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=0.08",
    "-frames:v", "2", "-c:v", "ffv1", "-pix_fmt", "bgr0",
    "-c:a", "pcm_s16le", "-video_track_timescale", "25", "-y", file,
  ]);
  const bytes = await readFile(file);
  const asset = await uploadNativeMedia(owner, {
    name: "socket-create.mov", bytes: bytes.length,
    async read(offset, length) { return bytes.subarray(offset, offset + length); },
  }, "socket-video", { chunkSize: 31 });
  const created = await owner.call("native.project.createFromMedia", {
    name: "Socket 原生工程", requestId: "socket-create-1",
    size: [64, 48], fps: [25, 1], audioRate: 48000,
    assets: [{
      id: asset.id, sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType,
    }],
  });
  const snapshot = JSON.parse(await owner.call("native.project.snapshot", {
    project: created.id, revision: created.revision.id,
  }));
  const track = snapshot.sequence.tracks.find((item: { kind: string }) => item.kind === "linked-av");
  expect(track.clips[0]).toMatchObject({ assetId: "socket-video", frames: [0, 2] });
  expect(track.clips[0].sourcePts.map(String)).toEqual(["0", "2"]);
  const preview = await owner.call("native.preview.render", {
    project: created.id, revision: created.revision.id,
    range: [0, 1], format: "png", burnCaptions: false,
  });
  expect(preview.qa).toMatchObject({ decodedFrames: 1, video: true });
  const chunks: Buffer[] = [];
  const downloaded = await downloadNativePreview(owner, {
    project: created.id, id: preview.id,
  }, async body => { chunks.push(Buffer.from(body)); }, {
    expected: preview.blob, revision: preview.revision, chunkSize: 17,
  });
  const rendered = Buffer.concat(chunks);
  expect(downloaded).toEqual({ blob: preview.blob, revision: preview.revision });
  expect(rendered.length).toBe(Number(preview.blob.bytes));
  expect(sha256Bytes(rendered)).toBe(preview.blob.sha256);
  const range = await readNativePreviewChunk(owner, {
    project: created.id, id: preview.id, offset: 1, length: 3,
  }, { expected: preview.blob, revision: preview.revision });
  expect(Buffer.from(range.body)).toEqual(rendered.subarray(1, 4));
  expect(sha256Bytes(bytes)).toBe(asset.sha256);
}, 30_000);
