import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeMediaUploads } from "../src/native/media-upload.js";
import { Scheduler } from "../src/native/scheduler.js";

it("disarms the expiry deadline when upload work is drained", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-native-upload-drain-"));
  const db = new DatabaseSync(":memory:");
  const cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const media = new NativeMediaUploads(db, cas, new Scheduler());
  vi.useFakeTimers();
  try {
    await media.begin(
      { role: "operator", device: "device-a" },
      { name: "pending.bin", bytes: 1 },
      () => {},
    );
    const deadline = () => (media as unknown as { deadline?: NodeJS.Timeout }).deadline;
    expect(deadline()).toBeDefined();

    await media.drain();
    expect(deadline()).toBeUndefined();
  } finally {
    await media.drain();
    vi.useRealTimers();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
