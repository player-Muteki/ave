import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import type { NativePreviewResult } from "@ave/contracts";
import { binaries } from "../src/runtime.js";
import { registerMedia } from "../src/native/media-entry.js";
import { NativeProjectService } from "../src/native/service.js";
import type { Scheduler } from "../src/native/scheduler.js";
import { nativeDispatcher } from "../src/native-rpc.js";

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let service: NativeProjectService;
let dispatch: ReturnType<typeof nativeDispatcher>;

const viewer = () => ({ role: "viewer" as const, device: randomUUID() });
const key = (actor: { role: string; device: string }) => `${actor.role}:${actor.device}`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-preview-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const { DatabaseSync } = await import("node:sqlite");
  service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
  dispatch = nativeDispatcher(service);
});

afterEach(async () => {
  await service.drain();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function createProject() {
  const file = join(root, `preview-${randomUUID()}.mov`);
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror",
    "-f", "lavfi", "-i", "color=c=blue:s=64x48:r=25:d=2",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=2",
    "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le",
    "-video_track_timescale", "25", "-shortest", "-y", file,
  ]);
  const media = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
  return service.create({
    name: "原生预览",
    snapshot: {
      format: "ave",
      schemaVersion: 1,
      assets: [{
        id: "A", sha256: media.sha256, videoTimeBase: [1, 25], audioRate: 48000, audioChannels: 1,
      }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [64, 48], fps: [25, 1], audioRate: 48000,
        tracks: [{
          id: "main", kind: "linked-av",
          clips: [{ id: "clip", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }],
        }],
      },
      constraints: [],
      annotations: [],
    },
  });
}

it("lets a viewer render and reconstruct a PNG preview without creating an export", async () => {
  const created = await createProject();
  const project = created.project.id;
  const revision = created.head.id;
  const actor = viewer();
  const response = await dispatch(actor, "native.preview.render", {
    project, revision, range: [0, 1], format: "png", burnCaptions: false,
  });
  const preview = response.value as NativePreviewResult;
  expect(preview.qa).toMatchObject({ decodedFrames: 1, video: true, audio: false, duration: 0 });
  expect(preview.blob.mediaType).toBe("image/png");
  expect(preview.planDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(preview.expiresAt).toBeGreaterThan(Date.now());

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(root, "ave.sqlite"));
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_pending_exports").get()).toEqual({ n: 0 });
  db.close();

  const chunks: Buffer[] = [];
  for (let offset = 0; offset < Number(preview.blob.bytes);) {
    const chunk = await dispatch(actor, "native.preview.download", {
      id: preview.id, project, offset, length: 17,
    });
    const body = chunk.body!;
    expect(body.length).toBeGreaterThan(0);
    expect(chunk.value).toMatchObject({
      id: preview.id, project, revision, offset, length: body.length, blob: preview.blob,
      sha256: sha256Bytes(body),
    });
    chunks.push(Buffer.from(body));
    offset += body.length;
  }
  const bytes = Buffer.concat(chunks);
  expect(bytes.length).toBe(Number(preview.blob.bytes));
  expect(sha256Bytes(bytes)).toBe(preview.blob.sha256);
}, 180_000);

it("renders a short scaled H.264 preview through the interactive path", async () => {
  const created = await createProject();
  const actor = viewer();
  const response = await dispatch(actor, "native.preview.render", {
    project: created.project.id,
    revision: created.head.id,
    range: [2, 6],
    format: "h264",
    quality: 60,
    scale: 0.5,
    burnCaptions: false,
  });
  const preview = response.value as NativePreviewResult;
  expect(preview.blob.mediaType).toBe("video/mp4");
  expect(preview.qa).toMatchObject({ decodedFrames: 4, video: true, audio: true });
  expect(preview.qa.duration).toBeGreaterThan(0);
  const chunk = await dispatch(actor, "native.preview.download", {
    id: preview.id, project: created.project.id, offset: 0, length: 64,
  });
  expect(chunk.body!.length).toBeGreaterThan(0);
  expect(chunk.value).toMatchObject({ sha256: sha256Bytes(chunk.body!) });
}, 180_000);

it("rejects invalid ranges, wrong devices or projects, out-of-range reads and expired previews", async () => {
  const created = await createProject();
  const project = created.project.id;
  const revision = created.head.id;
  for (const range of [undefined, [0, 2]] as const) {
    await expect(dispatch(viewer(), "native.preview.render", {
      project, revision, ...(range ? { range } : {}), format: "png", burnCaptions: false,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  }
  for (const scale of [0, 0.1]) {
    await expect(dispatch(viewer(), "native.preview.render", {
      project, revision, range: [0, 1], format: "h264", scale,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  }

  const actor = viewer();
  const response = await dispatch(actor, "native.preview.render", {
    project, revision, range: [0, 1], format: "png", burnCaptions: false,
  });
  const preview = response.value as NativePreviewResult;
  await expect(dispatch(viewer(), "native.preview.download", {
    id: preview.id, project, offset: 0, length: 1,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(dispatch(actor, "native.preview.download", {
    id: preview.id, project: randomUUID(), offset: 0, length: 1,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(dispatch(actor, "native.preview.download", {
    id: preview.id, project, offset: Number(preview.blob.bytes), length: 1,
  })).rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });

  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await expect(dispatch(actor, "native.preview.download", {
      id: preview.id, project, offset: 0, length: 1,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    vi.useRealTimers();
  }
}, 180_000);

it("rechecks device revocation and cancellation instead of returning preview bytes", async () => {
  const created = await createProject();
  const actor = viewer();
  const current = new Set([key(actor)]);
  const secure = nativeDispatcher(service, candidate => current.has(key(candidate)));
  const params = {
    project: created.project.id,
    revision: created.head.id,
    range: [0, 1],
    format: "png",
    burnCaptions: false,
  } as const;
  const response = await secure(actor, "native.preview.render", params);
  const preview = response.value as NativePreviewResult;
  current.delete(key(actor));
  await expect(secure(actor, "native.preview.download", {
    id: preview.id, project: created.project.id, offset: 0, length: 1,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(secure(actor, "native.preview.render", params))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  const other = viewer();
  const controller = new AbortController();
  controller.abort();
  await expect(dispatch(other, "native.preview.render", params, controller.signal))
    .rejects.toMatchObject({ code: "CANCELLED" });
}, 180_000);

it("collects expired preview bytes without another read or render", async () => {
  vi.useFakeTimers();
  try {
    const created = await createProject();
    const actor = viewer();
    const response = await dispatch(actor, "native.preview.render", {
      project: created.project.id,
      revision: created.head.id,
      range: [0, 1],
      format: "png",
      burnCaptions: false,
    });
    const preview = response.value as NativePreviewResult;
    const previews = (service as unknown as { previews: Map<string, unknown> }).previews;
    expect(previews.has(preview.id)).toBe(true);

    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(previews.has(preview.id)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
}, 180_000);

it("disarms the preview expiry timer when the service drains", async () => {
  vi.useFakeTimers();
  try {
    const created = await createProject();
    const actor = viewer();
    await dispatch(actor, "native.preview.render", {
      project: created.project.id,
      revision: created.head.id,
      range: [0, 1],
      format: "png",
      burnCaptions: false,
    });
    const deadline = () => (service as unknown as { previewDeadline?: NodeJS.Timeout }).previewDeadline;
    expect(deadline()).toBeDefined();

    await service.drain();
    expect(deadline()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
}, 180_000);

it.each([
  { label: "different devices", sameDevice: false },
  { label: "two connections on one device", sameDevice: true },
])("isolates cancellation between $label rendering the same preview", async ({ sameDevice }) => {
  const created = await createProject();
  const scheduler = (service as unknown as { scheduler: Scheduler }).scheduler;
  const original = scheduler.render.bind(scheduler);
  let calls = 0;
  let executions = 0;
  let markStarted!: () => void;
  const taskStarted = new Promise<void>(resolve => { markStarted = resolve; });
  let both!: () => void;
  const bothReached = new Promise<void>(resolve => { both = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  scheduler.render = (async (key, task, options) => {
    calls += 1;
    if (calls === 2) both();
    return original(key, async signal => {
      const execution = ++executions;
      if (execution === 1) markStarted();
      await gate;
      return task(signal);
    }, options);
  }) as Scheduler["render"];

  const firstController = new AbortController();
  const secondController = new AbortController();
  const params = {
    project: created.project.id,
    revision: created.head.id,
    range: [0, 1],
    format: "png",
    burnCaptions: false,
  } as const;
  const firstActor = viewer();
  const secondActor = sameDevice ? firstActor : viewer();
  const first = dispatch(firstActor, "native.preview.render", params, firstController.signal);
  let second: ReturnType<typeof dispatch> | undefined;
  try {
    // The aborted caller must own the first closure; compilation order is otherwise free to vary.
    await taskStarted;
    second = dispatch(secondActor, "native.preview.render", params, secondController.signal);
    await bothReached;
    const firstAssertion = expect(first).rejects.toMatchObject({ code: "CANCELLED" });
    const secondAssertion = expect(second).resolves.toBeDefined();
    firstController.abort();
    release();
    await firstAssertion;
    await secondAssertion;
    // An aborted subscriber settles before its independent task necessarily starts.
    await vi.waitFor(() => { expect(executions).toBe(2); }, { timeout: 5_000 });
  } finally {
    release();
    firstController.abort();
    secondController.abort();
    await Promise.allSettled(second ? [first, second] : [first]);
    scheduler.render = original;
  }
}, 180_000);

it("deduplicates renders within one device and connection", async () => {
  const created = await createProject();
  const scheduler = (service as unknown as { scheduler: Scheduler }).scheduler;
  const original = scheduler.render.bind(scheduler);
  let calls = 0;
  let executions = 0;
  let both!: () => void;
  const bothReached = new Promise<void>(resolve => { both = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  scheduler.render = (async (key, task, options) => {
    calls += 1;
    if (calls === 2) both();
    return original(key, async signal => {
      executions += 1;
      await gate;
      return task(signal);
    }, options);
  }) as Scheduler["render"];

  const actor = viewer();
  const controller = new AbortController();
  const params = {
    project: created.project.id,
    revision: created.head.id,
    range: [0, 1],
    format: "png",
    burnCaptions: false,
  } as const;
  const first = dispatch(actor, "native.preview.render", params, controller.signal);
  const second = dispatch(actor, "native.preview.render", params, controller.signal);
  try {
    await bothReached;
    release();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    const firstPreview = firstResponse.value as NativePreviewResult;
    const secondPreview = secondResponse.value as NativePreviewResult;
    expect(executions).toBe(1);
    expect(secondPreview.id).not.toBe(firstPreview.id);
    expect(secondPreview.blob).toEqual(firstPreview.blob);
  } finally {
    release();
    controller.abort();
    await Promise.allSettled([first, second]);
    scheduler.render = original;
  }
}, 180_000);
