import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EditPlanDraftV1, ObjectCandidate, ObjectEditWorkflow, Rational } from "@ave/contracts";
import {
  MANAGE_METHODS,
  MODEL_REGISTRY,
  READ_METHODS,
  alignCfrTrimRange,
  assertObjectEditTransition,
  assertRenderablePreview,
  canonicalJson,
  rationalSeconds,
  reduceRational,
  authorizeVideoMethod,
  candidateManifestHash,
  checkSeamContinuity,
  clampAnalysisRate,
  eligibleModels,
  evaluateObjectQa,
  nextFallback,
  planRemovalGeneration,
  planTrackWindows,
  playbackDurationSeconds,
  probeStartTime,
  rationalAdd,
  rationalCompare,
  rationalEquals,
  rationalSub,
  riskBand,
  riskScore,
  routeModel,
  validateEditPlanSemantics,
  seedAnchorPoints,
  summarizeDraftTimeline,
  toObjectCandidates,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const R0_SPEC = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../conformance/r0-baseline/baseline-spec.json"), "utf8"),
) as {
  rpcSurface: {
    mainSwitchMethods: string[];
    authorizationMatrix: {
      readMethods: string[];
      manageMethods: string[];
    };
  };
};

describe("@ave/domain", () => {
  it("selects whole source frames on the verified playback clock", () => {
    const time = (num: number, den = 1) => ({ num: String(num), den: String(den) });
    const rate = time(30000, 1001);
    const align = (start: number, duration: number, origin = time(0), frames = 464) =>
      alignCfrTrimRange({ start: time(start, 1000), duration: time(duration, 1000) }, rate, frames, origin);
    expect(align(0, 2000)).toEqual({ start: time(0), duration: time(1001, 500) });
    expect(align(20, 20)).toEqual({ start: time(1001, 30000), duration: time(1001, 30000) });
    expect(align(0, 2000, time(1), 1)).toEqual({ start: time(1), duration: time(1001, 30000) });
    expect(align(0, 40, time(-1, 100))).toEqual({ start: time(701, 30000), duration: time(1001, 30000) });
    expect(() => align(16000, 100)).toThrow(/超出/);
    expect(() => align(0, 100, time(1))).toThrow(/超出/);
    expect(alignCfrTrimRange({ start: time(1, 4), duration: time(2) }, rate, 464))
      .toEqual({ start: time(1, 4), duration: time(1001, 500) });
  });

  it("performs exact rational arithmetic and analysis rate clamping", () => {
    const a = { num: "1", den: "3" };
    const b = { num: "2", den: "6" };
    expect(rationalEquals(a, b)).toBe(true);
    expect(rationalCompare(rationalAdd(a, b), { num: "2", den: "3" })).toBe(0);
    expect(rationalCompare(rationalSub({ num: "5", den: "4" }, { num: "1", den: "2" }), { num: "3", den: "4" })).toBe(0);

    expect(clampAnalysisRate()).toBe("25/1");
    expect(clampAnalysisRate("1/2")).toBe("1/1");
    expect(clampAnalysisRate("5000/1")).toBe("1000/1");
    expect(clampAnalysisRate("50/2")).toBe("25/1");

    const origin = probeStartTime("-0.080000");
    expect(origin).toEqual({ num: "-80000", den: "1000000" });
    expect(
      playbackDurationSeconds("1.0", origin, [
        { kind: "video", timeBase: { num: "1", den: "90000" }, startPts: "-7200", durationTicks: "90000" },
      ]),
    ).toBe("1.000000");
  });

  it("validates EditPlan preview profile and summarizes timeline", () => {
    const hash = "a".repeat(64);
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-1",
      baseTimelineRevision: "1",
      baseAssetManifestHash: hash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Trim first second",
      trimOperations: [
        {
          opId: "op-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-1",
          source: { assetId: "asset-1", assetContentHash: hash, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    expect(() => assertRenderablePreview(draft)).not.toThrow();
    const summary = summarizeDraftTimeline(draft);
    expect(summary.mainTrackSegments).toBe(1);
    expect(summary.effectiveMainDurationSeconds).toBe("2.000");

    expect(() =>
      assertRenderablePreview({ ...draft, preferredDeterministicBackendId: "filmcraft" }),
    ).toThrow(/ffmpeg/i);
  });

  it("keeps a concatenated sequence on the first segment's frame grid", () => {
    const hash = "d".repeat(64);
    const video = (rate?: { num: string; den: string }) => ({
      streamUid: "stream:0",
      streamIndex: 0,
      kind: "video" as const,
      codec: "h264",
      width: 320,
      height: 180,
      ...(rate ? { averageRate: rate } : {}),
      timeBase: { num: "1", den: "90000" },
      disposition: {},
    });
    const audio = {
      streamUid: "stream:1",
      streamIndex: 1,
      kind: "audio" as const,
      codec: "aac",
      channels: 2,
      timeBase: { num: "1", den: "48000" },
      disposition: {},
    };
    const asset = (
      assetId: string,
      rate?: { num: string; den: string },
      withAudio = true,
    ): SourceAsset => ({
      assetId,
      original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
      displayName: `${assetId}.mp4`,
      streams: [...(rate ? [video(rate)] : [video()]), ...(withAudio ? [audio] : [])],
      presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
      probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
      sourceNeverWritable: true,
    });
    const assets = new Map([
      ["a25", asset("a25", { num: "25", den: "1" })],
      ["b30", asset("b30", { num: "30", den: "1" })],
      ["vfr", asset("vfr")],
      ["silent", asset("silent", { num: "25", den: "1" }, false)],
      // A still is a single picture: it carries no frame rate and no timeline.
      ["stillimg", { ...asset("stillimg"), streams: [{ ...video(), still: true }, audio] }],
    ]);
    const cfr = (indexSha: string, streamUid: string) =>
      streamUid === "stream:0" && indexSha === hash;
    const segment = (clipId: string, assetId: string, order: string, start: string, duration: Rational) => ({
      opId: `trim-${order}`,
      order,
      trackId: "v1",
      clipId,
      source: { assetId, assetContentHash: hash, streamUid: "stream:0", probeRevision: "1" },
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });
    const draftOf = (trimOperations: EditPlanDraftV1["trimOperations"]): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-seq",
      baseTimelineRevision: "1",
      baseAssetManifestHash: hash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "sequence",
      trimOperations,
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    // 2.0s @25fps + 1.4s (35 frames on the 25fps grid) is a whole-frame sequence.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([
          segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
          segment("c2", "b30", "2", "2", { num: "7", den: "5" }),
        ]),
        assets,
        cfr,
      ),
    ).not.toThrow();

    // A 30 fps 1.5s window is 37.5 frames on the 25 fps sequence grid.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([
          segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
          segment("c2", "b30", "2", "2", { num: "3", den: "2" }),
        ]),
        assets,
        cfr,
      ),
    ).toThrow(/sequence frame grid/);

    // With no constant-rate segment anywhere there is no grid to conform to: the
    // grid comes from the first segment that has one, and a still brings none.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([
          segment("c1", "vfr", "1", "0", { num: "2", den: "1" }),
          segment("c2", "b30", "2", "2", { num: "1", den: "1" }),
        ]),
        assets,
        (indexSha, streamUid) => cfr(indexSha, streamUid) && indexSha !== hash,
      ),
    ).toThrow(/constant-frame-rate segment/);

    // Speed is FilmCraft's `TrackItem.speed`: the source a segment consumes is its
    // slot times the factor, the sound has to copy that same window, and the
    // factor has to be one the renderer can play (0.25× … 4×).
    const spedUp = (speed: { num: string; den: string }, sourceDuration: { num: string; den: string }) =>
      draftOf([
        {
          ...segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
          speed,
          sourceRange: { start: { num: "0", den: "1" }, duration: sourceDuration },
        },
      ]);
    expect(() => validateEditPlanSemantics(spedUp({ num: "2", den: "1" }, { num: "4", den: "1" }), assets, cfr)).not.toThrow();
    expect(() =>
      validateEditPlanSemantics(spedUp({ num: "2", den: "1" }, { num: "2", den: "1" }), assets, cfr),
    ).toThrow(/record range times its speed/);
    expect(() =>
      validateEditPlanSemantics(spedUp({ num: "5", den: "1" }, { num: "10", den: "1" }), assets, cfr),
    ).toThrow(/between 0.25x and 4x/);
    expect(() =>
      validateEditPlanSemantics(spedUp({ num: "1", den: "8" }, { num: "1", den: "4" }), assets, cfr),
    ).toThrow(/between 0.25x and 4x/);

    // An authored rate is the grid: the operator's 30 fps wins over the footage's
    // 25, so 1.4 s (35 frames at 25, 42 at 30) is still whole frames, while a
    // duration that only lands on 25 fps frames is refused.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([
            segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
            segment("c2", "b30", "2", "2", { num: "7", den: "5" }),
          ]),
          sequenceRate: { num: "30", den: "1" },
        },
        assets,
        cfr,
      ),
    ).not.toThrow();
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([segment("c1", "a25", "1", "0", { num: "1", den: "25" })]),
          sequenceRate: { num: "30", den: "1" },
        },
        assets,
        cfr,
      ),
    ).toThrow(/whole frames of the sequence frame grid/);
    // …and it has to be a positive rational, not just any pair of digits.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([
            segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
            segment("c2", "a25", "2", "2", { num: "1", den: "1" }),
          ]),
          sequenceRate: { num: "0", den: "1" },
        },
        assets,
        cfr,
      ),
    ).toThrow(/positive rational/);

    // A single VFR segment keeps its own timestamps: the existing preview profile.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([segment("c1", "vfr", "1", "0", { num: "2", den: "1" })]),
        assets,
        () => false,
      ),
    ).not.toThrow();

    const crossfade = {
      opId: "tr-1",
      order: "1",
      trackId: "v1" as const,
      clipId: "c2",
      leftClipId: "c1",
      rightClipId: "c2",
      kind: "crossfade" as const,
      duration: { num: "2", den: "5" },
    };
    const withTransition = (trims: EditPlanDraftV1["trimOperations"]) => ({
      ...draftOf(trims),
      transitionOperations: [crossfade],
    });
    const pair = (rightAsset: string) => [
      segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
      segment("c2", rightAsset, "2", "2", { num: "7", den: "5" }),
    ];
    expect(() => validateEditPlanSemantics(withTransition(pair("a25")), assets, cfr)).not.toThrow();
    // Both rendered kinds share the same geometric constraints: only the pixels
    // at the cut differ (blend vs dip through black).
    expect(() =>
      validateEditPlanSemantics(
        { ...withTransition(pair("a25")), transitionOperations: [{ ...withTransition(pair("a25")).transitionOperations[0]!, kind: "fade" as const }] },
        assets,
        cfr,
      ),
    ).not.toThrow();
    // xfade/acrossfade need one rate on both sides of the cut.
    expect(() => validateEditPlanSemantics(withTransition(pair("b30")), assets, cfr)).toThrow(
      /same constant frame rate/,
    );
    // The renderer crossfades program audio across the whole main track.
    expect(() => validateEditPlanSemantics(withTransition(pair("silent")), assets, cfr)).toThrow(
      /audio stream on every main-track segment/,
    );
    // What the plan delivers: FilmCraft's `ExportSettings.range` — a slice of the
    // program, on the grid, inside it. Everything else is refused before approval.
    const ranged = (outputRange: { start: Rational; duration: Rational }) => ({
      ...draftOf([
        segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
        segment("c2", "b30", "2", "2", { num: "7", den: "5" }),
      ]),
      outputRange,
    });
    expect(() =>
      // 0.4 s (10 frames) in, 1.4 s (35 frames) long: both edges on the 25 fps grid.
      validateEditPlanSemantics(ranged({ start: { num: "2", den: "5" }, duration: { num: "7", den: "5" } }), assets, cfr),
    ).not.toThrow();
    expect(() =>
      // 3.6 s of delivery off a 3.4 s program (2.0 s + 1.4 s).
      validateEditPlanSemantics(ranged({ start: { num: "0", den: "1" }, duration: { num: "18", den: "5" } }), assets, cfr),
    ).toThrow(/must fit inside the program/);
    expect(() =>
      validateEditPlanSemantics(ranged({ start: { num: "0", den: "1" }, duration: { num: "1", den: "10" } }), assets, cfr),
    ).toThrow(/whole frames of the sequence frame grid/);
    expect(() =>
      validateEditPlanSemantics(ranged({ start: { num: "-1", den: "1" }, duration: { num: "1", den: "1" } }), assets, cfr),
    ).toThrow(/non-negative start and a positive duration/);
    expect(() =>
      validateEditPlanSemantics(ranged({ start: { num: "0", den: "1" }, duration: { num: "0", den: "1" } }), assets, cfr),
    ).toThrow(/non-negative start and a positive duration/);
    // A single VFR segment has no grid to land the slice's edges on.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([segment("c1", "vfr", "1", "0", { num: "2", den: "1" })]),
          outputRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
        },
        assets,
        () => false,
      ),
    ).toThrow(/needs a constant frame rate to land on/);

    // A transition plays over its two neighbours: longer than one of them, the
    // `xfade` offset would go negative and leave nothing to dissolve from.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...withTransition(pair("a25")),
          transitionOperations: [{ ...crossfade, duration: { num: "2", den: "1" } }],
        },
        assets,
        cfr,
      ),
    ).toThrow(/longer than (an adjacent segment|either clip)/);

    // A still is one picture looped at the grid; a speed factor would give it a
    // playback clock it does not have, so the plan is refused before rendering.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([segment("c1", "stillimg", "1", "0", { num: "2", den: "1" })]),
        assets,
        cfr,
      ),
    ).not.toThrow();
    expect(() =>
      validateEditPlanSemantics(
        draftOf([
          {
            ...segment("c1", "stillimg", "1", "0", { num: "2", den: "1" }),
            speed: { num: "2", den: "1" },
            sourceRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
          },
        ]),
        assets,
        cfr,
      ),
    ).toThrow(/still picture cannot carry a playback speed/);
    // Reverse is FilmCraft's own column next to speed: the window is read forwards
    // and played back from its end, so the same still cannot turn around either.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([{ ...segment("c1", "stillimg", "1", "0", { num: "2", den: "1" }), reverse: true }]),
        assets,
        cfr,
      ),
    ).toThrow(/still picture cannot play backwards/);
    // `reverse` buffers the whole segment before it can emit a frame, so a long
    // one is refused rather than silently eating the host's memory.
    expect(() =>
      validateEditPlanSemantics(
        draftOf([{ ...segment("c1", "a25", "1", "0", { num: "31", den: "1" }), reverse: true }]),
        assets,
        cfr,
      ),
    ).toThrow(/cannot be longer than 30 seconds/);
    expect(() =>
      validateEditPlanSemantics(
        draftOf([{ ...segment("c1", "a25", "1", "0", { num: "2", den: "1" }), reverse: true }]),
        assets,
        cfr,
      ),
    ).not.toThrow();
    // One decision lives on the trim: a reverse flag on the audio operation would
    // be ignored by the renderer, so the plan is refused instead.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([segment("c1", "a25", "1", "0", { num: "2", den: "1" })]),
          audioOperations: [
            {
              opId: "audio-1",
              order: "1",
              trackId: "v1" as const,
              clipId: "c1",
              source: { assetId: "a25", assetContentHash: hash, streamUid: "stream:1", probeRevision: "1" },
              sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
              recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
              gainMilli: "0",
              mute: false,
              reverse: true,
            },
          ],
        },
        assets,
        cfr,
      ),
    ).toThrow(/Put reverse on the trim operation/);

    // A frame hold (FilmCraft's `TrackItem.frame_hold`) names one media frame, so
    // it has to sit inside the window the segment claims to read, and it cannot be
    // combined with the two knobs that describe motion.
    const held = (patch: Record<string, unknown>) => () =>
      validateEditPlanSemantics(
        draftOf([
          {
            ...segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
            ...patch,
          },
        ]),
        assets,
        cfr,
      );
    expect(held({ frameHold: { num: "1", den: "2" } })).not.toThrow();
    expect(held({ frameHold: { num: "2", den: "1" } })).toThrow(/inside the segment's source range/);
    expect(held({ frameHold: { num: "3", den: "1" } })).toThrow(/inside the segment's source range/);
    expect(held({ frameHold: { num: "1", den: "2" }, reverse: true })).toThrow(
      /frozen picture cannot be reversed/,
    );
    expect(
      held({
        frameHold: { num: "1", den: "2" },
        speed: { num: "2", den: "1" },
        sourceRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
      }),
    ).toThrow(/frozen picture cannot carry a playback speed/);
    // A still is already one held frame: asking for a hold says nothing new.
    expect(
      () =>
        validateEditPlanSemantics(
          draftOf([
            {
              ...segment("c1", "stillimg", "1", "0", { num: "2", den: "1" }),
              frameHold: { num: "0", den: "1" },
            },
          ]),
          assets,
          cfr,
        ),
    ).toThrow(/already one held frame/);
    // The hold belongs to the trim, exactly like `reverse` does.
    expect(() =>
      validateEditPlanSemantics(
        {
          ...draftOf([segment("c1", "a25", "1", "0", { num: "2", den: "1" })]),
          audioOperations: [
            {
              opId: "audio-1",
              order: "1",
              trackId: "v1" as const,
              clipId: "c1",
              source: { assetId: "a25", assetContentHash: hash, streamUid: "stream:1", probeRevision: "1" },
              sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
              recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
              gainMilli: "0",
              mute: false,
              frameHold: { num: "1", den: "2" },
            },
          ],
        },
        assets,
        cfr,
      ),
    ).toThrow(/Put frameHold on the trim operation/);

    // Clip gain is bounded before it becomes a `volume=<dB>` filter.
    const gainOp = (gainMilli: string) => ({
      opId: "audio-1",
      order: "1",
      trackId: "v1" as const,
      clipId: "c1",
      source: { assetId: "a25", assetContentHash: hash, streamUid: "stream:1", probeRevision: "1" },
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      gainMilli,
      mute: false,
    });
    const withGain = (gainMilli: string) => ({
      ...draftOf([segment("c1", "a25", "1", "0", { num: "2", den: "1" })]),
      audioOperations: [gainOp(gainMilli)],
    });
    expect(() => validateEditPlanSemantics(withGain("-6000"), assets, cfr)).not.toThrow();
    expect(() => validateEditPlanSemantics(withGain("60001"), assets, cfr)).toThrow(/60 dB/);
    expect(() => validateEditPlanSemantics(withGain("-61000"), assets, cfr)).toThrow(/60 dB/);

    // Cue times are written into the SRT, so they are bounded by the *dissolved*
    // program (3.2 s), not by the sum of the record ranges (3.6 s).
    const cue = (duration: Rational) => ({
      opId: "caption-1",
      order: "1",
      trackId: "v1" as const,
      clipId: "c1",
      cueId: "cue-1",
      range: { start: { num: "0", den: "1" }, duration },
      text: "cue",
      mode: "metadata" as const,
    });
    const withCue = (duration: Rational) => ({
      ...withTransition(pair("a25")),
      subtitleOperations: [cue(duration)],
    });
    // 2.0 s + 1.4 s − 0.4 s dissolve = 3.0 s of program.
    expect(() => validateEditPlanSemantics(withCue({ num: "3", den: "1" }), assets, cfr)).not.toThrow();
    expect(() =>
      validateEditPlanSemantics(withCue({ num: "31", den: "10" }), assets, cfr),
    ).toThrow(/past the output duration/);

    // The overlay track is positioned, not spliced: a v2 segment needs both
    // offsets, the main track must carry none, and only v1/v2 exist.
    const overlayPair = (extra: Record<string, string | undefined> = {}) => [
      segment("c1", "a25", "1", "0", { num: "2", den: "1" }),
      {
        ...segment("c2", "a25", "1", "0", { num: "1", den: "1" }),
        order: "1",
        trackId: "v2" as const,
        overlayX: "16",
        overlayY: "16",
        ...extra,
      },
    ];
    expect(() => validateEditPlanSemantics(draftOf(overlayPair()), assets, cfr)).not.toThrow();
    // The overlay may appear part-way through the program (FilmCraft's upper
    // track has its own `start`), as long as it still fits inside it.
    expect(() =>
      validateEditPlanSemantics(draftOf(overlayPair({ recordRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "1" } } })), assets, cfr),
    ).not.toThrow();
    // 1.0 s start + 1.0 s overlay runs past the 2.0 s program.
    expect(() =>
      validateEditPlanSemantics(draftOf(overlayPair({ recordRange: { start: { num: "3", den: "2" }, duration: { num: "1", den: "1" } } })), assets, cfr),
    ).toThrow(/fit inside the program/);
    expect(() => validateEditPlanSemantics(draftOf(overlayPair({ overlayY: undefined })), assets, cfr)).toThrow(
      /both overlayX and overlayY/,
    );
    expect(() =>
      validateEditPlanSemantics(
        draftOf([
          { ...segment("c1", "a25", "1", "0", { num: "2", den: "1" }), overlayX: "0", overlayY: "0" },
        ]),
        assets,
        cfr,
      ),
    ).toThrow(/Omit overlayX and overlayY on v1/);
    expect(() =>
      validateEditPlanSemantics(
        draftOf([{ ...segment("c1", "a25", "1", "0", { num: "2", den: "1" }), trackId: "v3" as never }]),
        assets,
        cfr,
      ),
    ).toThrow(/Only tracks v1/);

    // A fade pair is rendered by `fade` on one segment, so the two ramps may not
    // overlap: in + out must fit the shot on both the picture and the sound.
    const withFades = (fadeIn: Rational, fadeOut: Rational) => ({
      ...draftOf([segment("c1", "a25", "1", "0", { num: "1", den: "1" })]),
      trimOperations: [
        { ...segment("c1", "a25", "1", "0", { num: "1", den: "1" }), fadeIn, fadeOut },
      ],
    });
    expect(() =>
      validateEditPlanSemantics(withFades({ num: "1", den: "5" }, { num: "1", den: "5" }), assets, cfr),
    ).not.toThrow();
    expect(() =>
      validateEditPlanSemantics(withFades({ num: "9", den: "10" }, { num: "9", den: "10" }), assets, cfr),
    ).toThrow(/Video fades must fit the segment duration/);

    // The delivery frame is the one size every segment is fitted into; sides must
    // be even because the encoder is 4:2:0, and the bounds match the RPC schema.
    const framed = (width: number, height: number) => ({ ...draftOf(pair("a25")), outputFrame: { width, height } });
    expect(() => validateEditPlanSemantics(framed(640, 360), assets, cfr)).not.toThrow();
    expect(() => validateEditPlanSemantics(framed(641, 360), assets, cfr)).toThrow(/even/);
    expect(() => validateEditPlanSemantics(framed(3842, 2160), assets, cfr)).toThrow(/64-3840/);

    // The A1 strip is a single fader/mute on the main track, applied after the
    // segment mix; it names the only track that carries program audio.
    const trackOp = (trackId: string, gainMilli: string) => ({
      opId: "atrack-1",
      order: "1",
      trackId,
      gainMilli,
      mute: false,
    });
    const withTrack = (operations: ReturnType<typeof trackOp>[]) => ({
      ...draftOf([segment("c1", "a25", "1", "0", { num: "2", den: "1" })]),
      audioTrackOperations: operations,
    });
    expect(() => validateEditPlanSemantics(withTrack([trackOp("v1", "-12000")]), assets, cfr)).not.toThrow();
    expect(() => validateEditPlanSemantics(withTrack([trackOp("v2", "-12000")]), assets, cfr)).toThrow(
      /main track/,
    );
    expect(() =>
      validateEditPlanSemantics(withTrack([trackOp("v1", "-12000"), trackOp("v1", "-6000")]), assets, cfr),
    ).toThrow(/one audio track operation/);
    expect(() => validateEditPlanSemantics(withTrack([trackOp("v1", "-60001")]), assets, cfr)).toThrow(
      /Track gain/,
    );

    // A caption style only exists in the burn-in filter graph; promising a
    // placement to a mov_text cue the player styles itself would be a lie.
    const styled = (mode: "metadata" | "burn-in") => ({
      ...withTransition(pair("a25")),
      subtitleOperations: [{ ...cue({ num: "3", den: "1" }), mode, style: { anchor: "top" as const, size: "large" as const } }],
    });
    expect(() => validateEditPlanSemantics(styled("metadata"), assets, cfr)).toThrow(
      /Caption style needs mode=burn-in/,
    );
    expect(() => validateEditPlanSemantics(styled("burn-in"), assets, cfr)).not.toThrow();
  });

  it("enforces R0 authorization matrix for viewer, operator, owner and unauthenticated", () => {
    expect([...READ_METHODS].sort()).toEqual([
      ...R0_SPEC.rpcSurface.authorizationMatrix.readMethods,
      "video.v1.get_editing_state", "video.v1.get_editing_version", "video.v1.list_editing_history",
    ].sort());
    expect([...MANAGE_METHODS].sort()).toEqual([...R0_SPEC.rpcSurface.authorizationMatrix.manageMethods].sort());

    expect(() => authorizeVideoMethod("video.v1.get_project", { principalId: "anon" })).toThrow();
    expect(() =>
      authorizeVideoMethod("video.v1.get_project", {
        principalId: "v1",
        editorPrincipal: { principalId: "v1", role: "viewer", projectIds: ["p1"] },
      }),
    ).not.toThrow();
    expect(() =>
      authorizeVideoMethod("video.v1.submit_plan", {
        principalId: "v1",
        editorPrincipal: { principalId: "v1", role: "viewer", projectIds: ["p1"] },
      }),
    ).toThrow();
    expect(() =>
      authorizeVideoMethod("video.v1.revoke_device", {
        principalId: "op1",
        editorPrincipal: { principalId: "op1", role: "operator", projectIds: ["p1"] },
      }),
    ).toThrow();
    expect(
      authorizeVideoMethod("video.v1.record_object_qa", {
        principalId: "owner",
        isLocalOwner: true,
      }).role,
    ).toBe("owner");
  });

  it("covers ObjectEdit FSM transitions, candidate ranking, anchor seeding, generation gate, windows & QA", () => {
    assertObjectEditTransition("analyzing", "awaiting_target_selection");
    assertObjectEditTransition("awaiting_target_selection", "completed");
    assertObjectEditTransition("awaiting_mask_review", "awaiting_mask_review");
    assertObjectEditTransition("awaiting_mask_review", "awaiting_generation_review");
    expect(() => assertObjectEditTransition("analyzing", "completed")).toThrow();

    const hash = "b".repeat(64);
    const candidates = toObjectCandidates(
      {
        backend: "opencv-hog",
        frameWidth: 640,
        frameHeight: 360,
        frames: 30,
        tracks: [
          {
            trackId: "t1",
            firstFrame: "0",
            lastFrame: "29",
            evidenceFrames: ["0", "15"],
            box: { x: 0.2, y: 0.2, width: 0.4, height: 0.5 },
            confidence: 0.9,
            areaRatio: 0.2,
            centrality: 0.8,
            motion: 0.1,
            occlusion: 0.05,
            visibility: 0.9,
          },
        ],
      },
      hash,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.role).toBe("protagonist");
    expect(candidateManifestHash(candidates)).toBe(candidateManifestHash([...candidates].reverse()));
    expect(riskBand(riskScore({ areaRatio: 0.1, occlusion: 0.1, motion: 0.1, overlapProtected: true }))).toBe("high");

    const pts = seedAnchorPoints(candidates[0]!, 640, 360);
    expect(pts.length).toBe(9);

    const workflow: ObjectEditWorkflow = {
      workflowId: "wf-1",
      projectId: "p1",
      assetId: "a1",
      assetContentHash: hash,
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
      baseTimelineRevision: "1",
      candidateManifestHash: candidateManifestHash(candidates),
      candidates: candidates as ObjectCandidate[],
      decisions: [{ objectId: candidates[0]!.objectId, decision: "remove" }],
      maskRevisionId: "mask-1",
      state: "awaiting_generation_review",
      workflowRevision: "3",
      createdAt: "2026-11-27T00:00:00Z",
    };
    const genPlan = planRemovalGeneration(workflow, {
      frames: 9,
      width: 640,
      height: 360,
      rotation: 0,
      sampleAspectRatio: "1:1",
      transfer: "bt709",
    });
    expect(genPlan.objectId).toBe(candidates[0]!.objectId);

    expect(
      evaluateObjectQa({ frames: "9", residualRatio: 0.01, completeRatio: 0.99, flickerRatio: 0.01 }).passed,
    ).toBe(true);
    expect(
      evaluateObjectQa({ frames: "9", residualRatio: 0.05, completeRatio: 0.99, flickerRatio: 0.01 }).passed,
    ).toBe(false);

    const windows = planTrackWindows(0, 160, { maxFrames: 81, overlap: 2 });
    expect(windows).toEqual([
      { firstFrame: 0, frameCount: 81, overlapBefore: 0 },
      { firstFrame: 79, frameCount: 81, overlapBefore: 2 },
    ]);
    expect(checkSeamContinuity(new Uint8Array([1, 1, 0]), new Uint8Array([1, 1, 0])).passed).toBe(true);

    expect(eligibleModels("detect").length).toBeGreaterThan(0);
    const route = routeModel("detect");
    expect(nextFallback(route, [route.primary.id]).stage).toBe("detect");
    expect(MODEL_REGISTRY.every((m) => m.license === "Apache-2.0")).toBe(true);
  });

  it("validates transition duration against both left and right clips with differing denominators", () => {
    const hash = "a".repeat(64);
    const makeDraft = (leftDur: Rational, rightDur: Rational, trDur: Rational): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-tr",
      baseTimelineRevision: "1",
      baseAssetManifestHash: hash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "transition check",
      trimOperations: [
        {
          opId: "t1",
          order: "1",
          trackId: "v1",
          clipId: "c1",
          source: { assetId: "a1", assetContentHash: hash, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "0", den: "1" }, duration: leftDur },
          recordRange: { start: { num: "0", den: "1" }, duration: leftDur },
        },
        {
          opId: "t2",
          order: "2",
          trackId: "v1",
          clipId: "c2",
          source: { assetId: "a1", assetContentHash: hash, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "0", den: "1" }, duration: rightDur },
          recordRange: { start: leftDur, duration: rightDur },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr1",
          order: "1",
          trackId: "v1",
          clipId: "c2",
          leftClipId: "c1",
          rightClipId: "c2",
          kind: "crossfade",
          duration: trDur,
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    // Left=10/1 (10s), Right=50/100 (0.5s), Transition=1/1 (1s) > Right -> MUST reject
    expect(() =>
      assertRenderablePreview(makeDraft({ num: "10", den: "1" }, { num: "50", den: "100" }, { num: "1", den: "1" })),
    ).toThrow(/longer than an adjacent segment/);

    // Left=200/100 (2s), Right=1/1 (1s), Transition=1/1 (1s) <= both -> MUST accept
    expect(() =>
      assertRenderablePreview(makeDraft({ num: "200", den: "100" }, { num: "1", den: "1" }, { num: "1", den: "1" })),
    ).not.toThrow();
  });

  it("canonicalJson omits undefined object properties and maps undefined array elements to null", () => {
    const serialized = canonicalJson({ b: 2, ignored: undefined, a: [1, undefined, { z: 1, x: undefined, y: 2 }] });
    expect(serialized).toBe('{"a":[1,null,{"y":2,"z":1}],"b":2}');
    expect(JSON.parse(serialized)).toEqual({ a: [1, null, { y: 2, z: 1 }], b: 2 });
  });

  it("reduces fractions by GCD in rationalAdd/rationalSub and keeps 64-segment NTSC timelines exact without float overflow", () => {
    expect(reduceRational(1001n, 30000n)).toEqual({ num: "1001", den: "30000" });
    expect(rationalAdd({ num: "1001", den: "30000" }, { num: "28999", den: "30000" })).toEqual({
      num: "1",
      den: "1",
    });
    expect(rationalSub({ num: "60000", den: "30000" }, { num: "15000", den: "30000" })).toEqual({
      num: "3",
      den: "2",
    });

    // Summing 64 NTSC segments with varying denominators (1001, 30000, 24000, 90000)
    // previously multiplied denominators into >250 digits, overflowing IEEE-754 Number to Infinity.
    const denoms = ["1001", "30000", "24000", "90000"];
    const trims = Array.from({ length: 64 }, (_, i) => {
      const den = denoms[i % denoms.length]!;
      return {
        opId: `op-${i + 1}`,
        order: String(i + 1),
        trackId: "v1" as const,
        clipId: `clip-${i + 1}`,
        source: { assetId: "a1", assetContentHash: "a".repeat(64), streamUid: "stream:0", probeRevision: "1" },
        sourceRange: { start: { num: "0", den: "1" }, duration: { num: den, den } },
        recordRange: { start: { num: String(i), den: "1" }, duration: { num: den, den } },
      };
    });
    const summary = summarizeDraftTimeline({
      schemaVersion: "video.edit-plan/v1",
      projectId: "p-ntsc-64",
      baseTimelineRevision: "1",
      baseAssetManifestHash: "a".repeat(64),
      preferredDeterministicBackendId: "ffmpeg",
      intent: "64 NTSC segments",
      trimOperations: trims,
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });
    expect(summary.mainDurationSeconds).toBe("64.000");
    expect(summary.effectiveMainDurationSeconds).toBe("64.000");
    expect(rationalSeconds({ num: (64n * 10n ** 400n).toString(), den: (10n ** 400n).toString() })).toBe("64.000");
  });
});
