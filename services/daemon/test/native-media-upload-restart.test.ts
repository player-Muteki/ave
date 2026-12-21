import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { Studio } from "../src/studio.js";

const roots: string[] = [];
let opened: Studio | undefined;

afterEach(async () => {
  await opened?.close();
  opened = undefined;
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

it("cleans only expired native uploads when Studio reopens", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-native-upload-restart-"));
  roots.push(root);
  opened = await Studio.open({ root });
  const actor = { role: "operator" as const, device: randomUUID() };
  const authorize = () => {};
  const body = new Uint8Array([1, 2, 3, 4]);
  const expired = await opened.native.media.begin(actor, {
    name: "expired.bin", bytes: body.length, mediaType: "application/octet-stream",
  }, authorize);
  const live = await opened.native.media.begin(actor, {
    name: "live.bin", bytes: body.length, mediaType: "application/octet-stream",
  }, authorize);
  for (const upload of [expired.upload, live.upload]) {
    await opened.native.media.chunk(actor, {
      upload, offset: 0, sha256: sha256Bytes(body),
    }, body, authorize);
  }

  const cas = new ContentAddressedStore(join(root, "cas"));
  expect(await exists(cas.temporaryUploadPath(expired.upload))).toBe(true);
  expect(await exists(cas.temporaryUploadPath(live.upload))).toBe(true);
  await opened.close();

  // Expire only one row while the daemon is down. Reopening must do the
  // cleanup itself; no test call to clearExpired() is allowed here.
  const migration = new DatabaseSync(join(root, "ave.sqlite"));
  migration.prepare("UPDATE native_media_uploads SET expires=? WHERE id=?")
    .run(Date.now() - 1, expired.upload);
  migration.close();
  opened = await Studio.open({ root });

  const check = new DatabaseSync(join(root, "ave.sqlite"));
  try {
    const rows = check.prepare("SELECT id FROM native_media_uploads ORDER BY id").all() as { id: string }[];
    expect({
      uploads: rows.map(row => row.id),
      expiredTemporary: await exists(cas.temporaryUploadPath(expired.upload)),
      liveTemporary: await exists(cas.temporaryUploadPath(live.upload)),
    }).toEqual({
      uploads: [live.upload],
      expiredTemporary: false,
      liveTemporary: true,
    });
  } finally {
    check.close();
  }
});
