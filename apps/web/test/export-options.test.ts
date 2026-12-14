import { expect, it } from "vitest";
import { documentOptions, exportOptions } from "../src/export-options.js";

function form(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ format: "h264", ...entries })) data.set(key, value);
  return data;
}

it("requests standalone interchange, marker and subtitle files without hidden video settings", () => {
  expect(documentOptions(form({ format: "fcpxml", quality: "54" }))).toEqual({
    id: "file.exportInterchange", params: { format: "fcpxml" },
  });
  expect(documentOptions(form({ format: "csv" }))).toEqual({ id: "markers.exportCsv", params: {} });
  expect(documentOptions(form({ format: "srt", track: "2" }))).toEqual({
    id: "captions.export", params: { format: "srt", track: "C2", dropFrame: true },
  });
  expect(() => documentOptions(form({ format: "vtt", track: "0" }))).toThrow();
  expect(documentOptions(form({ format: "png", frame: "10" }))).toBeUndefined();
});

it("submits only the selected frame and bit depth for a still", () => {
  expect(exportOptions(form({ format: "png", frame: "0", depth: "16" }), 72))
    .toStrictEqual({ format: "png", frame: 0, depth: 16 });
  expect(() => exportOptions(form({ format: "png", frame: "72", depth: "8" }), 72)).toThrow(/帧/);
  expect(() => exportOptions(form({ format: "png", frame: "", depth: "8" }), 72)).toThrow(/帧/);
});

it("keeps the full master by default and sends inclusive UI endpoints as a half-open frame range", () => {
  expect(exportOptions(form({ first: "", last: "", lufs: "", quality: "" }), 72)).toStrictEqual({ format: "h264" });
  expect(exportOptions(form({ first: "0", last: "0", quality: "0", burnCaptions: "no", captionSidecar: "vtt" }), 72))
    .toStrictEqual({ format: "h264", quality: 0, burnCaptions: false, captionSidecar: "vtt", range: { start: 0, end: 1 } });
  expect(exportOptions(form({ first: "71" }), 72).range).toEqual({ start: 71, end: 72 });
  expect(exportOptions(form({ last: "10", format: "wav", lufs: "-16" }), 72))
    .toStrictEqual({ format: "wav", loudnessLufs: -16, range: { start: 0, end: 11 } });
});

it("does not submit an invalid, reversed or out-of-date frame range for approval", () => {
  for (const [first, last] of [["10", "9"], ["0", "72"], ["-2", "1"], ["1.1", "2"], ["80", ""]]) {
    expect(() => exportOptions(form({ first, last }), 72)).toThrow(/帧/);
  }
  expect(() => exportOptions(form({}), 0)).toThrow(/帧/);
});
