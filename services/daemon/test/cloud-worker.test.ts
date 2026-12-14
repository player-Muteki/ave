import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { cloudWorkers, cloudConfig } from "../src/cloud-workers.js";
import type { WorkerContext } from "../src/workers.js";

const asr = {
  id: "office-asr", label: "语音工作站", revision: "whisper-v1", tasks: ["transcribe"],
  cost: "按分钟计费", endpoint: "https://asr.example.invalid/v2/jobs",
};
const key = "fixture-only-" + randomUUID();
it("rejects insecure destinations, embedded secrets, ambiguous endpoints and arbitrary config", () => {
  for (const endpoint of ["http://example.org", "https://key@example.org/api", "https://example.org/api?token=t",
    "https://example.org/#cache", "file:///tmp", "https://example.org/../v2"]) {
    expect(() => cloudConfig([{ ...asr, endpoint }])).toThrow();
  }
  expect(() => cloudConfig([{ ...asr, apiKey: key }])).toThrow();
  expect(() => cloudConfig([asr, asr])).toThrow();
});

it("releases only decoded audio after approval and imports validated words without disclosing IDs or file paths", async () => {
  const authorize = vi.fn(async () => key);
  let sent: RequestInit | undefined;
  const send = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    sent = options;
    return Response.json({ language: "zh", words: [{ text: "雨", start: 0, end: .1 }] });
  });
  const workers = cloudWorkers(cloudConfig([asr]), authorize, send);
  const s = await studio({ workers });
  const p = await s.createProject({ name: "工作区私密名称" });
  const project = await s.importFile(p.id, 1, await testClip(s.root));
  const asset = project.assets[0];
  const job = await s.processMedia(project.id, project.version, { task: "transcribe", asset: asset.id, language: "zh" });
  expect(job.approval?.summary).toContain("https://asr.example.invalid");
  expect(job.status).toBe("waiting");
  expect(authorize).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  s.approve(job.id, job.approval!.digest, true);
  const done = await s.waitForJob(job.id);
  expect(done, done.error).toMatchObject({ status: "succeeded" });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toBe(asr.endpoint);
  expect(new Headers(sent!.headers).get("authorization")).toBe("Bearer " + key);
  expect(sent?.redirect).toBe("error");
  const form = sent!.body as FormData;
  expect([...form.keys()]).toEqual(["manifest", "audio.wav"]);
  expect((form.get("audio.wav") as Blob).size).toBeGreaterThan(44);
  const manifest = String(form.get("manifest"));
  expect(JSON.parse(manifest).request).toEqual({ task: "transcribe", language: "zh" });
  for (const secret of [key, s.root, p.name, asset.id, asset.name, p.id]) expect(manifest).not.toContain(secret);
  expect(JSON.stringify([done, s.workers.catalog()])).not.toContain(key);
  expect((await s.workers.transcript(job.id)).words[0].text).toBe("雨");
});

it("restricts visual input and exact output sizes, refuses redirects and sanitizes provider failure", async () => {
  const s = await studio();
  const dir = s.root;
  const context: WorkerContext = {
    dir, signal: new AbortController().signal, step() {}, width: 2, height: 2, frames: 2, fps: { num: 24, den: 1 },
    request: { task: "generate", asset: randomUUID(), maskJob: randomUUID(), range: { start: 6, end: 8 },
      prompt: "改色", references: [{ frame: 6, asset: randomUUID() }] },
  };
  for (const [file, bytes] of [["reference-0.rgb", 12], ["mask.gray", 8], ["source.rgb", 24]] as const)
    await writeFile(join(dir, file), Buffer.alloc(bytes));
  const specs = cloudConfig([{ ...asr, tasks: ["generate"] }]);
  const auth = async () => key;
  for (const reply of [
    () => Response.redirect("https://other.invalid/", 307), () => new Response(key, { status: 401 }),
    () => new Response(new Uint8Array(25)), () => new Response(new Uint8Array(16)), () => { throw new Error(key); },
  ]) {
    const [w] = cloudWorkers(specs, auth, async () => reply());
    await expect(w.execute(context)).rejects.toThrow(expect.not.stringContaining(key));
  }
  const [w] = cloudWorkers(specs, auth, async (_, options) => {
    const body = options?.body as FormData;
    expect([...body.keys()]).toEqual(["manifest", "source.rgb", "mask.gray", "reference-0.rgb"]);
    expect(JSON.parse(String(body.get("manifest"))).request.references).toEqual([{ frame: 6 }]);
    return new Response(new Uint8Array(24), { headers: { "Content-Type": "application/octet-stream" } });
  });
  await w.execute(context);
  expect((await readFile(join(dir, "candidate.rgb"))).byteLength).toBe(24);
});
