import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Job } from "@ave/contracts";
import type { Connection, Progress } from "@ave/client-sdk";
import { Files, filmExtension } from "../src/files.js";

it("chooses the extension from the verified document and checks the approved format", () => {
  const doc = {
    status: "succeeded", approval: { granted: true },
    input: { kind: "document", command: { id: "file.exportFcp7Xml", params: {} } },
    result: { document: { format: "xml", warnings: [] }, blob: { mediaType: "application/xml" } },
  } as Job;
  expect(filmExtension(doc)).toBe(".xml");
  expect(() => filmExtension(doc, "captions")).toThrow();
  doc.result!.document!.format = "fcproj";
  expect(() => filmExtension(doc)).toThrow();
});

const data = Buffer.from("1\n00:00:00,000 --> 00:00:00,100\n海风\n");
const blob = {
  mediaType: "application/x-subrip", bytes: String(data.length),
  sha256: createHash("sha256").update(data).digest("hex"),
};
const job = {
  id: randomUUID(), status: "succeeded", approval: { granted: true },
  input: { kind: "export", options: { format: "h264", captionSidecar: "srt" } },
  result: { qa: { video: true }, sidecar: { format: "srt", cues: 1, blob } },
} as Job;

it("announces the save before reading, cancels before publication and never replaces an existing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ave-save-"));
  const output = join(dir, "approved.srt");
  const steps: (Progress | null)[] = [];
  let stop = true, requests = 0;
  const files = new Files(value => {
    steps.push(value);
    if (value?.bytes === 0 && stop) files.cancel();
  });
  const client = {
    async exchange(_method: string, { target }: { target: unknown }) {
      requests++;
      expect(target).toEqual({ kind: "job", id: job.id, part: "captions" });
      return { result: { blob, offset: 0, length: data.length, sha256: blob.sha256 }, body: data };
    },
  } as unknown as Connection;
  try {
    await expect(files.save(client, job, output, "captions")).rejects.toMatchObject({ code: "CANCELLED" });
    expect(requests).toBe(0);
    expect(steps).toEqual([{ name: "approved.srt", bytes: 0, total: data.length }, null]);
    expect(await readdir(dir)).toEqual([]);
    stop = false;
    await expect(files.save(client, job, output, "captions")).resolves.toBe(true);
    expect(await readFile(output)).toEqual(data);
    await expect(files.save(client, job, output, "captions")).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
    expect(await readFile(output)).toEqual(data);
    expect(await readdir(dir)).toEqual(["approved.srt"]);
    expect(steps.at(-1)).toBeNull();
  } finally { await rm(dir, { force: true, recursive: true }); }
});
