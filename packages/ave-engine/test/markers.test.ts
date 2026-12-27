/**
 * Markers: a named point or range on the program.
 *
 * The plan requires each new capability to come with a model field, operation
 * validation, a local query, an affected range, undo, preview, export and a
 * missing-capability notice. This checks the parts that live in the engine.
 */
import { describe, expect, it } from "vitest";
import { parseSnapshot, markersAt, markersOf, capabilityReport, type Snapshot } from "@ave/project-model";
import { apply } from "../src/index.js";

function snapshot(markers: unknown[] = []): Snapshot {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
      tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }] }],
    },
    constraints: [],
    annotations: [],
    markers,
  });
}

const request = (operations: unknown[]) => ({
  requestId: "r1", baseRevision: "r0", expectedVersion: 1, operations: operations as never,
});

describe("the model", () => {
  it("accepts a marker", () => {
    const project = snapshot([{ id: "m1", name: "换气", frames: [10, 20], note: "这里停顿" }]);
    expect(project.markers).toHaveLength(1);
    expect(project.markers[0]!.name).toBe("换气");
  });

  it("refuses a marker beyond the program", () => {
    expect(() => snapshot([{ id: "m1", name: "越界", frames: [90, 200] }]))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses a marker with an empty range", () => {
    expect(() => snapshot([{ id: "m1", name: "空", frames: [10, 10] }]))
      .toThrow();
  });

  it("refuses a duplicate marker id", () => {
    expect(() => snapshot([
      { id: "m1", name: "甲", frames: [0, 10] },
      { id: "m1", name: "乙", frames: [20, 30] },
    ])).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("defaults to no markers", () => {
    expect(snapshot().markers).toEqual([]);
  });
});

describe("operations", () => {
  it("adds a marker and reports its range as affected", () => {
    const result = apply(snapshot(), request([{ op: "marker.add", markerId: "m1", name: "换气", frames: [10, 20] }]));
    expect(result.snapshot.markers).toHaveLength(1);
    expect(result.created).toEqual(["m1"]);
    expect(result.diff).toEqual([{ type: "add", kind: "marker", id: "m1", trackId: "markers" }]);
    expect(result.affected.map(range => [range.start, range.end])).toEqual([[10n, 20n]]);
  });

  it("derives an id when the operation does not name one", () => {
    const result = apply(snapshot(), request([{ op: "marker.add", name: "换气", frames: [10, 20] }]));
    expect(result.created).toHaveLength(1);
    // The same request replayed derives the same id.
    const again = apply(snapshot(), request([{ op: "marker.add", name: "换气", frames: [10, 20] }]));
    expect(again.created).toEqual(result.created);
  });

  it("moves a marker and reports both where it was and where it is", () => {
    const before = snapshot([{ id: "m1", name: "换气", frames: [10, 20] }]);
    const result = apply(before, request([{ op: "marker.move", markerId: "m1", frames: [30, 40] }]));
    expect(result.snapshot.markers[0]!.frames).toEqual([30, 40]);
    // Both ranges are affected: the old place must be re-checked too.
    expect(result.affected.map(range => [range.start, range.end])).toEqual([[10n, 20n], [30n, 40n]]);
  });

  it("renames a marker without moving it", () => {
    const before = snapshot([{ id: "m1", name: "旧名", frames: [10, 20] }]);
    const result = apply(before, request([{ op: "marker.rename", markerId: "m1", name: "新名", note: "备注" }]));
    expect(result.snapshot.markers[0]!.name).toBe("新名");
    expect(result.snapshot.markers[0]!.note).toBe("备注");
    expect(result.snapshot.markers[0]!.frames).toEqual([10, 20]);
  });

  it("removes a marker", () => {
    const before = snapshot([{ id: "m1", name: "换气", frames: [10, 20] }]);
    const result = apply(before, request([{ op: "marker.remove", markerId: "m1" }]));
    expect(result.snapshot.markers).toEqual([]);
    expect(result.diff).toEqual([{ type: "remove", kind: "marker", id: "m1", trackId: "markers" }]);
  });

  it("refuses an operation on a marker that does not exist", () => {
    expect(() => apply(snapshot(), request([{ op: "marker.move", markerId: "missing", frames: [0, 10] }])))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(() => apply(snapshot(), request([{ op: "marker.rename", markerId: "missing", name: "x" }])))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(() => apply(snapshot(), request([{ op: "marker.remove", markerId: "missing" }])))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses a move that would leave the program", () => {
    const before = snapshot([{ id: "m1", name: "换气", frames: [10, 20] }]);
    expect(() => apply(before, request([{ op: "marker.move", markerId: "m1", frames: [90, 200] }])))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("a failing marker operation rejects the whole batch", () => {
    const before = snapshot();
    // The batch throws, and the caller's snapshot is never touched, so the
    // marker the first operation would have added does not exist.
    expect(() => apply(before, request([
      { op: "marker.add", markerId: "m1", name: "换气", frames: [10, 20] },
      { op: "marker.remove", markerId: "missing" },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(before.markers).toEqual([]);
  });
});

describe("local query", () => {
  const project = snapshot([
    { id: "m1", name: "甲", frames: [10, 20] },
    { id: "m2", name: "乙", frames: [50, 60] },
  ]);

  it("finds the markers covering a frame", () => {
    expect(markersAt(project, 15n).map(marker => marker.id)).toEqual(["m1"]);
    expect(markersAt(project, 25n)).toEqual([]);
    expect(markersAt(project, 55n).map(marker => marker.id)).toEqual(["m2"]);
  });

  it("treats the range as half open", () => {
    expect(markersAt(project, 10n)).toHaveLength(1);
    expect(markersAt(project, 19n)).toHaveLength(1);
    // The end is exclusive.
    expect(markersAt(project, 20n)).toHaveLength(0);
  });

  it("lists every marker in output order", () => {
    const list = markersOf(project);
    expect(list.map(marker => marker.id)).toEqual(["m1", "m2"]);
  });
});

describe("capability notice", () => {
  it("reports marker operations as implemented", () => {
    const report = capabilityReport();
    expect(report.implemented).toContain("marker.add");
    expect(report.implemented).toContain("marker.export");
  });

  it("still reports what is not implemented", () => {
    const report = capabilityReport();
    expect(report.unimplemented).toContain("sequence.transition");
    expect(report.unimplemented).toContain("color.hdr");
  });
});
