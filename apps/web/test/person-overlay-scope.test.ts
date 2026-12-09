import { describe, expect, it } from "vitest";
import type { EditingScope, EditingVersion, PlanningRunSummary, TimeRange } from "@ave/contracts";
import { personOverlayContinuation } from "../src/person-overlay-scope.js";

const range = (start: number, duration: number): TimeRange => ({
  start: { num: String(start), den: "1" }, duration: { num: String(duration), den: "1" },
});
const hash = "a".repeat(64);
function clip(clipId: string, trackId: string, start: number, duration: number, order: string) {
  return { clipId, trackId, order, opId: "trim-" + clipId,
    source: { assetId: clipId, assetContentHash: hash, streamUid: "video", probeRevision: "1" },
    recordRange: range(start, duration), sourceRange: range(0, duration) };
}
function sequence(): EditingVersion {
  return { projectId: "p", version: 2, parentVersion: 1, kind: "manual", author: "owner", summary: "", source: {},
    createdAt: "2026-12-01T00:00:00Z", document: { schemaVersion: "ave.editing/v1", sequenceId: "s",
      manualClipIds: [], splitSources: [], protectedClips: [], lockedTrackIds: [], draft: {
        schemaVersion: "video.edit-plan/v1", projectId: "p", baseTimelineRevision: "1", baseAssetManifestHash: hash,
        intent: "review clips", trimOperations: [
          clip("left", "v1", 0, 2, "1"), clip("middle", "v1", 2, 3, "2"), clip("right", "v1", 5, 2, "3"),
          clip("picture", "v2", 1, 1, "1"),
        ], transformOperations: [], transitionOperations: [], audioOperations: [], subtitleOperations: [], generationRequests: [],
        qaRequirements: [], maxCostMicros: "0", externalDestinations: [],
      } } };
}
function run(scope: EditingScope): PlanningRunSummary {
  return { runId: "r", projectId: "p", kind: "planning", state: "failed", createdAt: "2026-12-01T00:00:00Z",
    editing: { baseVersion: 2, scope } };
}

describe("continuing a person overlay inside the authorized programme interval", () => {
  it("merges contiguous selected clips on V1 and intersects them with the original time selection", () => {
    const current = sequence();
    const clipIds = ["middle", "left"];
    expect(personOverlayContinuation(run({ clipIds }), current).scope).toEqual({ clipIds: [], range: range(0, 5) });
    const cut = personOverlayContinuation(run({ clipIds, range: range(1, 3) }), current);
    expect(cut.scope).toEqual({ clipIds: [], range: range(1, 3) });
    expect(cut.label).toBeTruthy();
    expect(personOverlayContinuation(run({ clipIds, range: range(5, 1) }), current).blocked).toBe(true);
  });

  it("does not authorize the intervening programme frames between disjoint selected clips", () => {
    const result = personOverlayContinuation(run({ clipIds: ["left", "right"] }), sequence());
    expect(result.blocked).toBe(true);
    expect(result.scope).toBeUndefined();
  });

  it("respects a locked overlay track and pictures protected inside the half-open interval", () => {
    const current = sequence(), request = run({ clipIds: ["left"] });
    current.document.lockedTrackIds = ["v2"];
    expect(personOverlayContinuation(request, current).blocked).toBe(true);
    current.document.lockedTrackIds = [];
    current.document.protectedClips = [{ clipId: "picture", mode: "content" }];
    expect(personOverlayContinuation(request, current).blocked).toBe(true);
    current.document.protectedClips = [{ clipId: "middle", mode: "position" }];
    expect(personOverlayContinuation(request, current).scope).toEqual({ clipIds: [], range: range(0, 2) });
  });

  it("keeps exact clip identities when the original selection includes V2", () => {
    const scope = { clipIds: ["left", "picture"], range: range(1, 1) };
    expect(personOverlayContinuation(run(scope), sequence())).toEqual({ scope });
  });

  it("blocks a stale selection after a timeline edit, including one with a selected V2 clip", () => {
    const current = sequence();
    current.version++;
    for (const clipIds of [["left"], ["picture"]]) {
      const result = personOverlayContinuation(run({ clipIds }), current);
      expect(result.blocked).toBe(true);
      expect(result.scope).toBeUndefined();
    }
  });
});
