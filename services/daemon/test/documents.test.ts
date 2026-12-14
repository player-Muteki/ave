import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { approvedDelivery, DocumentCommandSchema, type DocumentCommand, type Job } from "@ave/contracts";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { checkDocument } from "../src/validate-document.js";

it("rejects truncated interchange, XML, subtitle and LUT files even if an engine reported success", () => {
  for (const [format, content] of [
    ["aaf", "Root Entry"], ["omf", "OMFI:OOBJ:ObjClass"], ["edl", "TITLE: early\nFCM: NON-DROP FRAME\n"],
    ["xml", "<xmeml><sequence></xmeml>"], ["fcpxml", "<fcpxml><sequence>"], ["otio", '{"OTIO_SCHEMA":"Timeline.1"}'],
    ["ttml", "<tt><body></body></tt>"], ["stl", "850STL"], ["mcc", "File Format=MacCaption_MCC V1.0"],
    ["cube", "LUT_3D_SIZE 17\n0 0 0\n"], ["3dl", "0 32 64\n0 0 0\n"], ["fcgt", "{}"],
  ] as const) expect(() => checkDocument(Buffer.from(content), format, 1), format).toThrow();
});

it("only accepts typed, path-free document requests and bounds expensive output options", () => {
  for (const wrong of [
    { id: "file.exportEdl", params: { path: "/tmp/file.edl" } },
    { id: "file.exportInterchange", params: { format: "zip" } },
    { id: "file.exportAaf", params: { audio: "embedded" } },
    { id: "file.exportOmf", params: { mixdownVideo: true } },
    { id: "file.exportSelectionProject", params: { items: [] } },
    { id: "captions.export", params: { format: "srt", track: "../C1" } },
    { id: "graphics.template.export", params: { clip: 1, name: "标题", embedFonts: true } },
    { id: "lumetri.exportCube", params: { clip: 1, size: 256 } },
    { id: "lut.export", params: { lut: "file:///home/foreign.cube" } },
    { id: "markers.exportCsv", params: { dir: "/" } },
  ]) expect(DocumentCommandSchema.safeParse(wrong).success, wrong.id).toBe(false);
});

it("gates every non-media FilmCraft export, verifies relative links, and never edits the active project", async () => {
  const s = await studio();
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const src = await testClip(s.root);
  const original = sha256Bytes(await readFile(src));
  const p = await s.createProject({ name: "剪辑 试验" });
  const placed = await s.importFile(p.id, p.version, src);
  const clip = placed.timeline.tracks.find(t => t.kind === "video" && t.clips.length)!.clips[0].id;
  const edited = await s.edit(p.id, placed.version, [
    { id: "effects.apply", params: { clips: [clip], effect: "lumetri" } },
    { id: "markers.add", params: { target: "program", name: "开场", time: 0 } },
    { id: "captions.import", params: { format: "srt", text:
      "1\n00:00:00,125 --> 00:00:00,500\nHi!\n\n2\n00:00:01,000 --> 00:00:01,750\nOK\n" } },
    { id: "graphics.newText", params: { text: "AVE", seconds: 1, track: 1, newClip: true } },
  ]);
  const { id, version } = edited;
  const title = edited.timeline.tracks.flatMap(t => t.clips).find(c => c.name === "AVE")!.id;
  const items = [edited.assets[0].item];
  const cases: [string, string, Record<string, unknown>][] = [
    ["file.exportInterchange", "xml", {}], ["file.exportEdl", "edl", {}], ["file.exportFcp7Xml", "xml", {}],
    ["file.exportFcpxml", "fcpxml", {}], ["file.exportOtio", "otio", {}], ["file.exportAaf", "aaf", {}],
    ["file.exportOmf", "omf", {}], ["file.exportSelectionProject", "fcproj", { items }], ["file.exportAle", "ale", { items }],
    ["markers.exportCsv", "csv", {}], ["lumetri.exportCube", "cube", { clip, size: 17 }],
    ["graphics.template.export", "fcgt", { name: "片头", clip: title }], ["file.exportGraphicsTemplate", "fcgt", { name: "片头", clip: title }],
    ...["srt", "vtt", "ttml", "dfxp", "scc", "mcc", "stl"].map(format =>
      ["captions.export", format, { format, track: "C1" }] as [string, string, Record<string, unknown>]),
    ...["cube", "3dl"].map(format =>
      ["lut.export", format, { lut: "builtin:slog3-sgamut3cine-to-rec709", format }] as [string, string, Record<string, unknown>]),
  ];
  const gated = (await s.commands()).filter(c => c.policy === "approval");
  expect(new Set(gated.map(c => c.id))).toEqual(new Set(["file.exportFrame", "file.exportMedia", "export.quick", ...cases.map(c => c[0])]));
  for (const c of gated) expect(c.params, c.id).not.toContain('"path"');
  const access = (job: Job, role: "owner" | "viewer" | "operator") =>
    s.transfers.read({ role, device: randomUUID() }, { target: { kind: "job", id: job.id }, offset: 0, length: 16 });
  for (const [command, format, params] of cases) {
    const job = s.exportDocument(id, version, DocumentCommandSchema.parse({ id: command, params }));
    expect(job.status).toBe("waiting");
    expect(job.approval?.summary).toContain(format.toUpperCase());
    expect(() => approvedDelivery(job)).toThrow();
    expect(() => s.approve(job.id, "a".repeat(64), true)).toThrow();
    s.approve(job.id, job.approval!.digest, true);
    const done = await s.waitForJob(job.id);
    expect(done.status, command + "/" + format + " " + done.error).toBe("succeeded");
    expect(done.result?.qa).toBeUndefined();
    expect(done.result?.document?.format).toBe(format);
    const blob = approvedDelivery(done);
    expect(() => approvedDelivery(done, "captions")).toThrow();
    const bytes = Buffer.from(await cas.readBytes(blob));
    expect(sha256Bytes(bytes)).toBe(blob.sha256);
    expect(bytes.includes(s.root) || bytes.includes(Buffer.from(s.root, "utf16le"))).toBe(false);
    expect(JSON.stringify(done)).not.toContain(s.root);
    if (["xml", "fcpxml", "edl", "otio", "ale", "fcproj", "omf", "aaf"].includes(format)) {
      expect(bytes.includes("../media/") || bytes.includes(Buffer.from("../media/", "utf16le")), command).toBe(true);
      expect(done.approval?.summary).toContain("不含素材");
    }
    if (format === "edl") expect(done.result!.document!.warnings.length).toBeGreaterThan(0);
    if (format === "srt" || format === "vtt") expect(done.result?.document?.records).toBe(2);
    if (format === "csv") expect(bytes.toString()).toContain("开场");
    await expect(access(done, "viewer")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    if (format === "fcproj") await expect(access(done, "operator")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    else expect((await access(done, "operator")).body).toEqual(bytes.subarray(0, 16));
    expect((await access(done, "owner")).body).toEqual(bytes.subarray(0, 16));
  }
  expect(sha256Bytes(await readFile(src))).toBe(original);
  expect(s.project(id)).toMatchObject({ version, revision: edited.revision });
  expect((await s.navigate(id, version, "undo")).revision).toBe(placed.revision);
});

it("invalidates stale approvals and never publishes missing or failed document results", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "换版" });
  const first = await s.importFile(p.id, p.version, await testClip(s.root));
  const command: DocumentCommand = { id: "file.exportEdl", params: {} };
  const pending = s.exportDocument(p.id, first.version, command);
  const current = await s.edit(p.id, first.version, [{ id: "markers.add", params: { target: "program", time: 0 } }]);
  expect(() => s.approve(pending.id, pending.approval!.digest, true)).toThrow();
  const bad = s.exportDocument(p.id, current.version, { id: "lumetri.exportCube", params: { clip: 777, size: 17 } });
  s.approve(bad.id, bad.approval!.digest, true);
  const failed = await s.waitForJob(bad.id);
  expect(failed.status).toBe("failed");
  expect(failed.result).toBeUndefined();
  const next = s.exportDocument(p.id, current.version, command);
  s.approve(next.id, next.approval!.digest, false);
  expect(s.job(next.id).status).toBe("rejected");
  expect(() => approvedDelivery(s.job(next.id))).toThrow();
});
