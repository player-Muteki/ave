import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeMediaUploads } from "../src/native/media-upload.js";
import { Scheduler } from "../src/native/scheduler.js";

it("reads receipts with the same asset schema exposed by the contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-native-upload-receipt-"));
  const db = new DatabaseSync(":memory:");
  const cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const media = new NativeMediaUploads(db, cas, new Scheduler());
  const actor = { role: "operator", device: "device-a" };
  const upload = randomUUID();
  const sha256 = "a".repeat(64);
  const assetId = "asset-a";
  try {
    db.prepare("INSERT INTO native_media_receipts VALUES(?,?,?,?,?,?,?)").run(
      upload,
      actor.device,
      actor.role,
      sha256,
      assetId,
      Date.now() + 60_000,
      JSON.stringify({
        id: assetId,
        sha256,
        mediaType: "application/octet-stream",
        // Fourteen digits exceed NativeMediaAssetSchema and the upload limit.
        bytes: "10000000000000",
      }),
    );

    await expect(media.finish(actor, { upload, sha256, assetId }, () => {})).rejects.toThrow();
  } finally {
    await media.drain();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
