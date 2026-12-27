import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { NativeProjectService } from "../src/native/service.js";

function serviceWithPreview(device: string | undefined) {
  const service = Object.create(NativeProjectService.prototype) as NativeProjectService;
  const id = randomUUID();
  const project = randomUUID();
  const record = {
    project,
    device,
    revision: randomUUID(),
    planDigest: "a".repeat(64),
    blob: { sha256: "b".repeat(64), bytes: "1", mediaType: "image/png" },
    qa: { decodedFrames: 1, video: true, audio: false, duration: 0 },
    audioAdjustments: [],
    bytes: new Uint8Array([7]),
    expiresAt: Date.now() + 60_000,
  };
  Object.assign(service, { previews: new Map([[id, record]]) });
  return { service, id, project };
}

it("reads a preview only for its rendering device and project", async () => {
  const { service, id, project } = serviceWithPreview("device-a");
  await expect(service.readPreviewChunk({
    id, project, device: "device-a", offset: 0, length: 1,
  })).resolves.toMatchObject({ body: new Uint8Array([7]) });
  await expect(service.readPreviewChunk({
    id, project, device: "device-b", offset: 0, length: 1,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(service.readPreviewChunk({
    id, project: randomUUID(), device: "device-a", offset: 0, length: 1,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("keeps the trusted in-process preview path compatible", async () => {
  const { service, id, project } = serviceWithPreview(undefined);
  await expect(service.readPreviewChunk({
    id, project, offset: 0, length: 1,
  })).resolves.toMatchObject({ body: new Uint8Array([7]) });
});
