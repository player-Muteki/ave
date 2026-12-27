import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import type { NativeProject } from "@ave/contracts";
import { binaries } from "../src/runtime.js";
import { registerMedia } from "../src/native/media-entry.js";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";

const roots: string[] = [];
let root: string;
let db: DatabaseSync;
let cas: ContentAddressedStore;
let service: NativeProjectService;
let dispatch: ReturnType<typeof nativeDispatcher>;
const owner = { role: "owner" as const, device: randomUUID() };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-create-media-"));
  roots.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  db = new DatabaseSync(join(root, "ave.sqlite"));
  service = new NativeProjectService(db, cas, root);
  dispatch = nativeDispatcher(service);
});

afterEach(async () => {
  await service.drain();
  db.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function registerNtsc() {
  const file = join(root, "ntsc.mov");
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-threads", "1",
    "-f", "lavfi", "-i", "color=c=blue:s=64x48:r=30000/1001:d=0.1001",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.1001",
    "-frames:v", "3", "-c:v", "ffv1", "-pix_fmt", "bgr0",
    "-c:a", "pcm_s16le", "-video_track_timescale", "30000", "-y", file,
  ]);
  return registerMedia(cas, file, { id: "N", mediaType: "video/quicktime" });
}

async function create(media: Awaited<ReturnType<typeof registerNtsc>>, requestId = "create-ntsc") {
  const response = await dispatch(owner, "native.project.createFromMedia", {
    name: "NTSC 原生工程",
    requestId,
    size: [64, 48],
    fps: [30000, 1001],
    audioRate: 48000,
    assets: [{
      id: media.id, sha256: media.sha256, bytes: media.bytes, mediaType: media.mediaType,
    }],
  });
  return response.value as NativeProject;
}

it("creates an exact native project from registered media, previews it and replays creation", async () => {
  const media = await registerNtsc();
  const created = await create(media);
  expect(created).toMatchObject({ name: "NTSC 原生工程", version: 1 });
  const snapshot = await service.snapshot(created.id, created.revision.id);
  const track = snapshot.sequence.tracks.find(item => item.kind === "linked-av");
  expect(track).toBeDefined();
  if (track?.kind !== "linked-av") throw new Error("missing linked-av track");
  expect(track.clips).toHaveLength(1);
  expect(track.clips[0]).toMatchObject({ assetId: "N", frames: [0, 3] });
  expect(track.clips[0]!.sourcePts.map(String)).toEqual(["0", "3003"]);
  expect(track.clips[0]!.speed).toBeUndefined();
  expect(snapshot.assets[0]).toMatchObject({
    id: "N", sha256: media.sha256, videoTimeBase: [1, 30000], audioRate: 48000,
  });

  const preview = await service.preview({
    project: created.id,
    revision: created.revision.id,
    range: [0, 3],
    format: "h264",
    scale: 0.5,
    burnCaptions: false,
    authorize() {},
  });
  expect(preview.qa).toMatchObject({ decodedFrames: 3, video: true, audio: true });

  await expect(create(media)).resolves.toMatchObject({ id: created.id, revision: created.revision });
  await expect(dispatch(owner, "native.project.createFromMedia", {
    name: "同键不同参数", requestId: "create-ntsc", size: [64, 48], fps: [30000, 1001], audioRate: 48000,
    assets: [{ id: media.id, sha256: media.sha256, bytes: media.bytes, mediaType: media.mediaType }],
  })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
}, 60_000);

it("returns the same creation after reopening the daemon database", async () => {
  const media = await registerNtsc();
  const created = await create(media, "create-restart");
  await service.drain();
  db.close();
  db = new DatabaseSync(join(root, "ave.sqlite"));
  service = new NativeProjectService(db, cas, root);
  dispatch = nativeDispatcher(service);

  await expect(create(media, "create-restart")).resolves.toMatchObject({
    id: created.id, revision: created.revision,
  });
  expect(service.listProjects()).toHaveLength(1);
});

it("refuses a whole asset whose duration is not an exact output frame count", async () => {
  const file = join(root, "one-25fps.mov");
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-threads", "1",
    "-f", "lavfi", "-i", "color=c=red:s=64x48:r=25:d=0.04",
    "-frames:v", "1", "-c:v", "ffv1", "-pix_fmt", "bgr0",
    "-video_track_timescale", "25", "-y", file,
  ]);
  const media = await registerMedia(cas, file, { id: "P", mediaType: "video/quicktime" });
  await expect(create(media, "create-nonintegral"))
    .rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  expect(service.listProjects()).toHaveLength(0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_create_requests").get()).toEqual({ n: 0 });
});

it("renames, appends media and archives the same project with version checks", async () => {
  const media = await registerNtsc();
  const original = await create(media);
  const project = original.id;
  const renamed = await dispatch(owner, "native.project.rename", { project, version: 1, name: "晨光" });
  expect(renamed.value).toMatchObject({ id: project, version: 2, name: "晨光" });
  await expect(dispatch(owner, "native.project.archive", {project,version:1})).rejects.toMatchObject({code:"REVISION_CONFLICT"});
  const appended=await dispatch(owner,"native.project.attach",{
    project,version:2,requestId:randomUUID(),
    assets:[{id:"second",sha256:media.sha256,bytes:media.bytes,mediaType:media.mediaType}],
  });
  expect(appended.value).toMatchObject({id:project,version:3});
  const snapshot=await service.snapshot(project);
  expect(snapshot.assets).toHaveLength(2);
  expect(snapshot.sequence.tracks[0]).toMatchObject({clips:[{assetId:"N"},{assetId:"second"}]});
  await dispatch(owner,"native.project.archive",{project,version:3});
  expect(service.listProjects()).toHaveLength(0);
  expect((await service.snapshot(project)).assets).toHaveLength(2);
});
