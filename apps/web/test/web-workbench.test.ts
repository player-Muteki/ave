import { describe, expect, it } from "vitest";
import { OUTPUT_AUDIO_CHANNELS, OUTPUT_MEDIA_KINDS, OUTPUT_QUALITIES } from "@ave/contracts";
import { deliveryControls } from "../src/components/DeliveryStrip.js";
import {
  SEQUENCE_CAPTION_SIDECARS,
  SEQUENCE_DELIVERY_RATES,
  SEQUENCE_OUTPUT_FRAMES,
} from "../src/workbench-state.js";
import {
  nextShuttleSpeed,
  shouldIgnoreSingleKeyShortcut,
  snapToTargets,
} from "../src/keyboard-scope.js";
import {
  alignDurationToGrid,
  buildSequenceDraft,
  captionSidecarFor,
  keyframeSecondsFor,
  bitrateCapFor,
  audioChannelsFor,
  audioCurveFor,
  pixelAspectFor,
  h264LevelFor,
  centeredAspectCrop,
  describeDelivery,
  rangeSeconds,
  updateSequenceRange,
  nextSequenceRotation,
  parseTransitionSeconds,
  planSequenceCuts,
  outputFrameFor,
  outputLoudnessFor,
  outputQualityFor,
  outputScalingFor,
  outputRateFor,
  outputMediaFor,
  razorSequence,
  splitSequenceAt,
  divideCaptionLines,
  countSequenceCaptions,
  nextOverlayCorner,
  nextOverlaySize,
  nextFadeSeconds,
  buildSingleTrimDraft,
  clampTrimWindow,
  deriveProjectHealth,
  deriveRenderBarStatus,
  describeAssetMeta,
  defaultStillDuration,
  describeSequence,
  formatGainDb,
  formatSequenceSpeed,
  nextSequenceSpeed,
  sequenceClipFromResolved,
  sequenceSourceRequest,
  sequenceSpeedOf,
  isStillAsset,
  moveSequenceClip,
  nextSequenceGain,
  findActiveMention,
  formatBytes,
  formatTimecode,
  groupRunEvents,
  parseComposerCommand,
  readTrimRange,
  describeSequenceHistory,
  emptySequenceEditHistory,
  recordSequenceEdit,
  redoSequenceEdit,
  sameSequenceClips,
  undoSequenceEdit,
  SEQUENCE_HISTORY_LIMIT,
  secondsToCleanString,
  sequenceRateFor,
  sequenceDeliveryRange,
  sequenceMarkedRange,
  dissolvedProgramSeconds,
  slideTrimWindow,
  stepPromptHistory,
  stillClipRange,
  transitionLengthFrames,
} from "../src/workbench-state.js";

describe("@ave/web workbench", () => {
  it("builds single-trim EditPlanDraftV1 with rational time and ffmpeg backend", () => {
    const hash = "a".repeat(64);
    const draft = buildSingleTrimDraft(
      {
        protocolVersion: "1",
        projectId: "proj-1",
        title: "Test",
        revision: "1",
        baseAssetManifestHash: hash,
        assets: [],
        plans: [],
        approvals: [],
        jobs: [],
        objectEdits: [],
        latestSeq: "0",
      },
      {
        assetId: "asset-1",
        original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
        displayName: "clip.mp4",
        streams: [
          {
            streamUid: "stream:0",
            streamIndex: 0,
            kind: "video",
            codec: "h264",
            timeBase: { num: "1", den: "25" },
            disposition: {},
          },
        ],
        presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
        probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
        sourceNeverWritable: true,
      },
      readTrimRange("0", "2"),
      "Keep 2s",
    );

    expect(draft.preferredDeterministicBackendId).toBe("ffmpeg");
    expect(draft.trimOperations[0]!.recordRange.duration).toEqual({ num: "2", den: "1" });
    expect(() =>
      buildSingleTrimDraft(
        {
          protocolVersion: "1",
          projectId: "proj-1",
          title: "Test",
          revision: "1",
          baseAssetManifestHash: hash,
          assets: [],
          plans: [],
          approvals: [],
          jobs: [],
          objectEdits: [],
          latestSeq: "0",
        },
        {
          assetId: "asset-1",
          original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
          displayName: "clip.mp4",
          streams: [],
          presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
          probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
          sourceNeverWritable: true,
        },
        readTrimRange("0", "1"),
        "bad",
      ),
    ).toThrow();
  });

  it("preserves decimal seconds without floating-point conversion", () => {
    expect(readTrimRange(".25", "2.0020")).toEqual({
      start: { num: "25", den: "100" },
      duration: { num: "2002", den: "1000" },
    });
    expect(() => readTrimRange("-1", "2")).toThrow();
    expect(() => readTrimRange("0", "0.00")).toThrow();
  });

  it("formats SMPTE timecodes, byte sizes, clamps and slides timeline trim handles safely", () => {
    expect(formatTimecode(0, 25)).toBe("00:00:00:00");
    expect(formatTimecode(62.4, 25)).toBe("00:01:02:10");
    expect(formatTimecode(-3, 30)).toBe("00:00:00:00");
    expect(formatBytes("934610")).toBe("912.7 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(secondsToCleanString(1.2500001)).toBe("1.25");
    expect(clampTrimWindow(-1, 10, 4)).toEqual({ start: 0, duration: 4 });
    expect(clampTrimWindow(3.5, 2, 4)).toEqual({ start: 3.5, duration: 0.5 });
    expect(slideTrimWindow(1, 2, 1.5, 4)).toEqual({ start: 2, duration: 2 });
    expect(slideTrimWindow(1, 2, -2, 4)).toEqual({ start: 0, duration: 2 });
  });

  it("parses Agent composer slash commands, cursor mentions, history recall, and summarizes metadata", () => {
    expect(parseComposerCommand("/trim 0.5 1.5 保留精彩片段")).toEqual({
      kind: "trim",
      start: "0.5",
      duration: "1.5",
      intent: "保留精彩片段",
    });
    expect(parseComposerCommand("/cuts")).toEqual({ kind: "cuts" });
    expect(parseComposerCommand("/waveform")).toEqual({ kind: "waveform" });
    expect(parseComposerCommand("/object")).toEqual({ kind: "object" });
    expect(parseComposerCommand("帮我保留前两秒")).toEqual({
      kind: "prompt",
      text: "帮我保留前两秒",
    });

    expect(findActiveMention("/tr", 3)).toEqual({ kind: "/", query: "tr", start: 0, end: 3 });
    expect(findActiveMention("裁剪 @demo", 8)).toEqual({ kind: "@", query: "demo", start: 3, end: 8 });
    expect(findActiveMention("普通文字", 4)).toBeNull();

    expect(stepPromptHistory(["/cuts", "/trim 0 2"], -1, "up", "")).toEqual({
      nextIndex: 1,
      text: "/trim 0 2",
    });
    expect(stepPromptHistory(["/cuts", "/trim 0 2"], 1, "up", "")).toEqual({
      nextIndex: 0,
      text: "/cuts",
    });
    expect(stepPromptHistory(["/cuts", "/trim 0 2"], 1, "down", "draft")).toEqual({
      nextIndex: -1,
      text: "draft",
    });

    const hash = "b".repeat(64);
    const meta = describeAssetMeta(
      {
        assetId: "a1",
        original: { sha256: hash, bytes: "1000", mediaType: "video/mp4" },
        displayName: "demo.mp4",
        streams: [
          {
            streamUid: "v0",
            streamIndex: 0,
            kind: "video",
            codec: "h264",
            width: 1920,
            height: 1080,
            averageRate: { num: "30000", den: "1001" },
            timeBase: { num: "1", den: "30000" },
            disposition: {},
          },
          {
            streamUid: "a0",
            streamIndex: 1,
            kind: "audio",
            codec: "aac",
            timeBase: { num: "1", den: "48000" },
            disposition: {},
          },
        ],
        presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
        probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
        sourceNeverWritable: true,
      },
      null,
    );
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1080);
    expect(meta.fps).toBeCloseTo(29.97, 2);
    expect(meta.videoCodec).toBe("h264");
    expect(meta.audioCodec).toBe("aac");
  });

  it("derives the delivery chain from approvals and the jobs they started", () => {
    const hash64 = "0".repeat(64);
    const approval = (purpose: "preview" | "final" | "export", status: "pending" | "approved" | "rejected") => ({
      approvalId: `ap-${purpose}`,
      projectId: "p",
      subjectType: purpose === "preview" ? "edit_plan" : purpose === "final" ? "candidate_revision" : "export",
      subjectId: purpose === "preview" ? "s" : purpose === "final" ? "job-preview" : "job-final",
      subjectRevision: "0",
      subjectHash: hash64,
      planHash: hash64,
      baseTimelineRevision: "0",
      purpose,
      requiredInputs: [],
      diffSummary: { intent: "", operationCount: 1, summary: "" },
      generationCostCapMicros: "0",
      externalDestinations: [],
      status,
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    const job = (purpose: "preview" | "final" | "export", state: string, artifacts: unknown[] = []) => ({
      jobId: `job-${purpose}`,
      projectId: "p",
      revision: "0",
      planHash: hash64,
      approvalId: `ap-${purpose}`,
      kind: purpose,
      state,
      artifacts,
    });
    const steps = (input: { approvals: unknown[]; jobs: unknown[] }) =>
      describeDelivery(input as never).steps.map((s) => `${s.label}:${s.state}`);

    // Nothing submitted yet.
    expect(steps({ approvals: [], jobs: [] })).toEqual([
      "预览:idle",
      "成片:idle",
      "导出:idle",
    ]);
    // Preview approved, job rendering, then awaiting review (the daemon already
    // opened the final gate, which is why "final" is pending, not idle).
    expect(
      steps({ approvals: [approval("preview", "approved"), approval("final", "pending")], jobs: [job("preview", "rendering_preview")] }),
    ).toEqual(["预览:rendering", "成片:awaiting_approval", "导出:idle"]);
    expect(
      steps({ approvals: [approval("preview", "approved"), approval("final", "pending")], jobs: [job("preview", "awaiting_review")] }),
    ).toEqual(["预览:awaiting_review", "成片:awaiting_approval", "导出:idle"]);
    // Once the final gate is approved the preview is settled, even though its job
    // never leaves `awaiting_review`.
    expect(
      steps({
        approvals: [approval("preview", "approved"), approval("final", "approved")],
        jobs: [job("preview", "awaiting_review"), job("final", "rendering_final")],
      }),
    ).toEqual(["预览:ready", "成片:rendering", "导出:idle"]);
    // Delivery approval opens only after the final render; then export completes.
    expect(
      steps({
        approvals: [approval("preview", "approved"), approval("final", "approved"), approval("export", "pending")],
        jobs: [job("preview", "awaiting_review"), job("final", "awaiting_delivery_approval")],
      }),
    ).toEqual(["预览:ready", "成片:awaiting_delivery", "导出:awaiting_approval"]);
    const delivered = describeDelivery({
      approvals: [approval("preview", "approved"), approval("final", "approved"), approval("export", "approved")],
      jobs: [
        job("preview", "awaiting_review"),
        job("final", "awaiting_delivery_approval"),
        job("export", "completed", [{ kind: "export" }]),
      ],
    } as never);
    expect(delivered.steps.map((s) => s.state)).toEqual(["ready", "ready", "ready"]);
    // The strip only offers the save action once the export job really finished.
    expect(delivered.exportJob?.jobId).toBe("job-export");
    // A rejection and a failure are not "waiting".
    expect(
      steps({ approvals: [approval("preview", "rejected")], jobs: [] }),
    ).toEqual(["预览:rejected", "成片:idle", "导出:idle"]);
    expect(
      steps({ approvals: [approval("preview", "approved")], jobs: [job("preview", "failed")] }),
    ).toEqual(["预览:failed", "成片:idle", "导出:idle"]);
  });

  it("computes J/K/L shuttle speeds, focus-scope guards, snapping, project health, render bar, and event groups", () => {
    expect(nextShuttleSpeed(0, "l")).toBe(1);
    expect(nextShuttleSpeed(1, "l")).toBe(2);
    expect(nextShuttleSpeed(4, "l")).toBe(8);
    expect(nextShuttleSpeed(8, "l")).toBe(8);
    expect(nextShuttleSpeed(2, "k")).toBe(0);
    expect(nextShuttleSpeed(0, "j")).toBe(-1);
    expect(nextShuttleSpeed(-2, "j")).toBe(-4);
    expect(nextShuttleSpeed(0, "l", true)).toBe(0.25);
    expect(nextShuttleSpeed(0, "j", true)).toBe(-0.25);

    expect(
      shouldIgnoreSingleKeyShortcut(
        { isComposing: true, key: "i", metaKey: false, ctrlKey: false, altKey: false, target: null },
        false,
      ),
    ).toBe(true);
    expect(
      shouldIgnoreSingleKeyShortcut(
        { isComposing: false, key: " ", metaKey: false, ctrlKey: false, altKey: false, target: null },
        true,
      ),
    ).toBe(true);
    expect(
      shouldIgnoreSingleKeyShortcut(
        { isComposing: false, key: "l", metaKey: false, ctrlKey: false, altKey: false, target: null },
        false,
      ),
    ).toBe(false);

    expect(snapToTargets(1.94, [0, 2, 4], 0.1)).toEqual({ snapped: 2, target: 2 });
    expect(snapToTargets(1.5, [0, 2, 4], 0.1)).toEqual({ snapped: 1.5, target: null });

    expect(deriveProjectHealth(null)).toBe("done");
    expect(deriveRenderBarStatus(null, false)).toBe("none");

    const grouped = groupRunEvents([
      { eventId: "e1", projectId: "p", seq: "1", type: "run.tool_call", timestamp: "2026-01-01T00:00:00Z", payload: {} },
      { eventId: "e2", projectId: "p", seq: "2", type: "run.tool_result", timestamp: "2026-01-01T00:00:01Z", payload: {} },
      { eventId: "e3", projectId: "p", seq: "3", type: "run.settled", timestamp: "2026-01-01T00:00:02Z", payload: {} },
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]!.events).toHaveLength(2);
    expect(grouped[1]!.terminal).toBe(true);
  });

  it("reads duration × speed of media into a slot and writes the factor into the plan", () => {
    const hash = "f".repeat(64);
    const stream = (uid: string, index: number, kind: "video" | "audio", extra = {}) => ({
      streamUid: uid,
      streamIndex: index,
      kind,
      codec: kind === "video" ? "h264" : "aac",
      ...(kind === "video" ? { width: 640, height: 360, averageRate: { num: "25", den: "1" } } : { channels: 2 }),
      timeBase: { num: "1", den: kind === "video" ? "25" : "48000" },
      disposition: {},
      ...extra,
    });
    const asset = (assetId: string, name: string, still = false) => ({
      assetId,
      original: { sha256: hash, bytes: "100", mediaType: still ? "image/png" : "video/mp4" },
      displayName: name,
      streams: still
        ? [stream("v0", 0, "video", { still: true as const, averageRate: undefined, codec: "png" })]
        : [stream("v0", 0, "video"), stream("a0", 1, "audio")],
      presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
      probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
      sourceNeverWritable: true as const,
    });
    const project = {
      protocolVersion: "1",
      projectId: "proj-speed",
      title: "Speed",
      revision: "2",
      baseAssetManifestHash: hash,
      assets: [asset("a-25", "a.mp4"), asset("still-1", "frame.png", true)],
      plans: [],
      approvals: [],
      jobs: [],
      objectEdits: [],
      latestSeq: "0",
    };

    // The ladder is a cycle, and 1× is the "no override" rung.
    expect(nextSequenceSpeed(undefined)).toBe("2");
    expect(nextSequenceSpeed("0.5")).toBe("1");
    expect(nextSequenceSpeed("1")).toBe("2");
    expect(nextSequenceSpeed("2")).toBe("0.5");
    expect(formatSequenceSpeed({ num: "2", den: "1" })).toBe("2×");
    expect(formatSequenceSpeed({ num: "1", den: "2" })).toBe("0.5×");

    // A 2× clip keeps its 2 s slot but reads 4 s of media; its sound copies the
    // same window, and the program length does not move.
    const fast = { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), speed: "2" };
    const fastView = describeSequence(project, [fast]);
    expect(fastView.clips[0]!.sourceRange).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "4", den: "1" },
    });
    expect(fastView.clips[0]!.recordRange.duration).toEqual({ num: "2", den: "1" });
    expect(fastView.clips[0]!.speed).toEqual({ num: "2", den: "1" });
    expect(fastView.totalSec).toBe(2);
    // Half speed reads half the media into the same slot.
    expect(
      describeSequence(project, [{ ...fast, speed: "0.5" }]).clips[0]!.sourceRange.duration,
    ).toEqual({ num: "1", den: "1" });
    // Unreadable or zero speeds fall back to 1× instead of inventing a factor.
    expect(sequenceSpeedOf({ ...fast, speed: "abc" })).toEqual({ num: "1", den: "1" });
    expect(sequenceSpeedOf({ ...fast, speed: "0" })).toEqual({ num: "1", den: "1" });

    const draft = buildSequenceDraft(project, [fast], "2 倍速");
    expect(draft.trimOperations[0]!.speed).toEqual({ num: "2", den: "1" });
    expect(draft.trimOperations[0]!.sourceRange.duration).toEqual({ num: "4", den: "1" });
    // 1× stays absent so the plan keeps its old shape.
    expect(
      buildSequenceDraft(project, [{ ...fast, speed: undefined }], "原速").trimOperations[0]!.speed,
    ).toBeUndefined();

    // Reverse is its own flag, not a negative speed: the window is unchanged and
    // the plan carries one boolean the renderer turns into `reverse`.
    const flipped = { ...fast, reverse: true };
    expect(describeSequence(project, [flipped]).clips[0]!.sourceRange.duration).toEqual({
      num: "4",
      den: "1",
    });
    expect(buildSequenceDraft(project, [flipped], "倒放").trimOperations[0]!.reverse).toBe(true);
    // Forward playback leaves the field out, so an untouched plan keeps its hash.
    expect(
      buildSequenceDraft(project, [{ ...fast, reverse: undefined }], "正向").trimOperations[0]!.reverse,
    ).toBeUndefined();

    // FilmCraft's Add Frame Hold: the picture freezes on the clip's first source
    // frame (derived, never typed), and the plan refuses the two knobs that
    // describe motion instead of silently dropping the hold.
    const heldClip = { id: "hold-1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("1", "2"), hold: true };
    const heldDraft = buildSequenceDraft(project, [heldClip], "定格").trimOperations[0]!;
    expect(heldDraft.frameHold).toEqual({ num: "1", den: "1" });
    expect(heldDraft.reverse).toBeUndefined();
    expect(buildSequenceDraft(project, [heldClip], "定格").trimOperations[0]!.speed).toBeUndefined();
    expect(
      buildSequenceDraft(project, [{ ...heldClip, hold: undefined }], "没定格").trimOperations[0]!
        .frameHold,
    ).toBeUndefined();
    expect(() =>
      buildSequenceDraft(project, [{ ...heldClip, reverse: true }], "定格又倒放"),
    ).toThrow(/在倒放，不能再定格/);
    expect(() => buildSequenceDraft(project, [{ ...heldClip, speed: "2" }], "定格又变速")).toThrow(
      /在变速，不能再定格/,
    );
    expect(() =>
      buildSequenceDraft(
        project,
        [
          {
            id: "hold-2",
            assetId: "still-1",
            assetName: "frame.png",
            range: stillClipRange({ num: "25", den: "1" }),
            hold: true,
          },
        ],
        "静帧定格",
      ),
    ).toThrow(/静帧，本身就是定格/);

    // What the plan delivers: empty fields mean the whole program, otherwise the
    // two edges are floored to the grid (they become frame boundaries).
    const grid = { num: "25", den: "1" };
    expect(sequenceDeliveryRange("", "", grid)).toBeUndefined();
    expect(sequenceDeliveryRange("0.4", "1.5", grid)).toEqual({
      start: { num: "2", den: "5" },
      duration: { num: "37", den: "25" },
    });
    expect(() => sequenceDeliveryRange("0.4", "", grid)).toThrow(/写了起点就要写长度/);
    expect(() => sequenceDeliveryRange("", "0.01", grid)).toThrow(/至少要一整帧/);
    expect(() => sequenceDeliveryRange("0", "1", null)).toThrow(/需要序列帧栅格/);
    // Only an authored slice reaches the plan, so a whole-program plan keeps its
    // hash and its old behaviour.
    const sliced = buildSequenceDraft(project, [fast], "只交付中间一段", {
      range: { start: { num: "2", den: "5" }, duration: { num: "7", den: "5" } },
    });
    expect(sliced.outputRange).toEqual({
      start: { num: "2", den: "5" },
      duration: { num: "7", den: "5" },
    });
    expect(buildSequenceDraft(project, [fast], "全长").outputRange).toBeUndefined();

    // FilmCraft's Sequence In/Out marks: untyped, they are the delivery range.
    // The Out point is inclusive (`export_range` adds one frame), the far edge is
    // cut to the program, and a reversed pair is refused instead of collapsed.
    expect(sequenceMarkedRange(null, null, grid, 3)).toBeUndefined();
    expect(sequenceMarkedRange(null, 1, grid, 3)).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "26", den: "25" },
    });
    expect(sequenceMarkedRange(0.5, null, grid, 3)).toEqual({
      start: { num: "12", den: "25" },
      duration: { num: "63", den: "25" },
    });
    expect(sequenceMarkedRange(0.5, 1, grid, 3)).toEqual({
      start: { num: "12", den: "25" },
      duration: { num: "14", den: "25" },
    });
    // A stale mark past the end delivers to the end the renderer can reach.
    expect(sequenceMarkedRange(0.5, 9, grid, 3)).toEqual(sequenceMarkedRange(0.5, null, grid, 3));
    expect(() => sequenceMarkedRange(3, null, grid, 3)).toThrow(/入点要落在成片之内/);
    expect(() => sequenceMarkedRange(2, 1, grid, 3)).toThrow(/出点不能早于入点/);
    expect(() => sequenceMarkedRange(0.5, null, null, 3)).toThrow(/帧栅格/);
    // The marked range reaches the plan like a typed one does.
    expect(
      buildSequenceDraft(project, [fast], "含出点", {
        range: sequenceMarkedRange(null, 1, grid, 3),
      }).outputRange,
    ).toEqual({ start: { num: "0", den: "1" }, duration: { num: "26", den: "25" } });

    // The dissolved program is the record sum minus what the transitions eat; the
    // band cursor, the overlay and the marks are all bounded by it.
    expect(dissolvedProgramSeconds(3, [])).toBe(3);
    expect(dissolvedProgramSeconds(3, [{ seconds: 0.4 }, { seconds: 0.4 }])).toBe(2.2);
    expect(dissolvedProgramSeconds(0.2, [{ seconds: 0.4 }])).toBe(0);

    // The razor splits the media at the speed: 1 s of a 2× clip consumes 2 s.
    const razor = splitSequenceAt(describeSequence(project, [fast]), [], 1)!;
    expect(razor.sequence[0]!.range.duration).toEqual({ num: "1", den: "1" });
    expect(razor.sequence[1]!.range).toEqual({
      start: { num: "2", den: "1" },
      duration: { num: "1", den: "1" },
    });
    // …and the halves still tile the same program.
    expect(describeSequence(project, razor.sequence).totalSec).toBe(2);

    // A still has no source time to read at half speed.
    const stillClip = {
      id: "p1",
      assetId: "still-1",
      assetName: "frame.png",
      range: stillClipRange({ num: "25", den: "1" }),
      speed: "2",
    };
    expect(() => describeSequence(project, [stillClip])).toThrow(/没有源时间可变速/);

    // The daemon resolves the source window, so a clip that wants more media than
    // exists comes back shortened — and the slot shrinks with it.
    const asked = sequenceSourceRequest(fast);
    expect(asked).toEqual({ start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } });
    const clamped = sequenceClipFromResolved(fast, {
      start: { num: "0", den: "1" },
      duration: { num: "3", den: "1" },
    });
    expect(clamped.range.duration).toEqual({ num: "3", den: "2" });
  });

  it("pins the sequence to an authored frame grid and writes it into the plan", () => {
    const hash = "e".repeat(64);
    const clip = (assetId: string, name: string, rate: { num: string; den: string }) => ({
      assetId,
      original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
      displayName: name,
      streams: [
        {
          streamUid: "v0",
          streamIndex: 0,
          kind: "video" as const,
          codec: "h264",
          width: 640,
          height: 360,
          averageRate: rate,
          timeBase: { num: "1", den: rate.num },
          disposition: {},
        },
        {
          streamUid: "a0",
          streamIndex: 1,
          kind: "audio" as const,
          codec: "aac",
          channels: 2,
          timeBase: { num: "1", den: "48000" },
          disposition: {},
        },
      ],
      presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
      probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
      sourceNeverWritable: true as const,
    });
    const project = {
      protocolVersion: "1",
      projectId: "proj-rate",
      title: "Rate",
      revision: "2",
      baseAssetManifestHash: hash,
      assets: [clip("a-25", "a.mp4", { num: "25", den: "1" })],
      plans: [],
      approvals: [],
      jobs: [],
      objectEdits: [],
      latestSeq: "0",
    };

    expect(sequenceRateFor("source")).toBeNull();
    expect(sequenceRateFor("30")).toEqual({ num: "30", den: "1" });
    expect(() => sequenceRateFor("nope")).toThrow(/未知的序列帧率/);

    // The grid decides how a short window lands: 0.1 s is two 25 fps frames
    // (0.08 s) but three 30 fps frames (exactly 0.1 s).
    const shortClip = { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "0.1") };
    const followed = describeSequence(project, [shortClip]);
    expect(followed.rate).toEqual({ num: "25", den: "1" });
    expect(followed.clips[0]!.recordRange.duration).toEqual({ num: "2", den: "25" });
    const pinned = describeSequence(project, [shortClip], sequenceRateFor("30"));
    expect(pinned.rate).toEqual({ num: "30", den: "1" });
    expect(pinned.clips[0]!.recordRange.duration).toEqual({ num: "1", den: "10" });
    // An authored rate is a grid like any other, so it still refuses nonsense.
    expect(() => describeSequence(project, [shortClip], { num: "0", den: "1" })).toThrow(/正有理数/);

    // The plan carries it only when the operator pinned one: the daemon then holds
    // the program to that grid instead of deriving it from the first clip.
    const twoClips = [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1.4") },
    ];
    expect(buildSequenceDraft(project, twoClips, "跟随素材").sequenceRate).toBeUndefined();
    const authored = buildSequenceDraft(project, twoClips, "作者帧率", {
      rate: sequenceRateFor("30"),
    });
    expect(authored.sequenceRate).toEqual({ num: "30", den: "1" });
    // 2 s and 1.4 s are whole frames of 30 fps, so the record ranges are untouched.
    expect(authored.trimOperations.map((op) => op.recordRange.duration)).toEqual([
      { num: "2", den: "1" },
      { num: "7", den: "5" },
    ]);
    // A still is laid out on the authored grid too, not on the 30 fps fallback: the
    // author's choice wins over the slideshow default.
    expect(
      describeSequence(
        project,
        [{ id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "0.1") }],
        sequenceRateFor("60"),
      ).clips[0]!.frameCount,
    ).toBe("6");
  });

  it("holds a still picture for the still default duration on the sequence grid", () => {
    const hash = "d".repeat(64);
    const video = (uid: string, rate: { num: string; den: string } | null, still = false) => ({
      streamUid: uid,
      streamIndex: 0,
      kind: "video" as const,
      codec: still ? "png" : "h264",
      width: 640,
      height: 360,
      ...(rate ? { averageRate: rate } : {}),
      timeBase: { num: "1", den: "25" },
      ...(still ? { still: true as const } : {}),
      disposition: {},
    });
    const audio = {
      streamUid: "a0",
      streamIndex: 1,
      kind: "audio" as const,
      codec: "aac",
      channels: 2,
      timeBase: { num: "1", den: "48000" },
      disposition: {},
    };
    const asset = (
      assetId: string,
      name: string,
      rate: { num: string; den: string } | null,
      still = false,
    ) => ({
      assetId,
      original: { sha256: hash, bytes: "100", mediaType: still ? "image/png" : "video/mp4" },
      displayName: name,
      streams: [video("v0", rate, still), ...(still ? [] : [audio])],
      presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
      probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
      sourceNeverWritable: true as const,
    });
    const still = asset("still-1", "frame.png", null, true);
    const clip = asset("a-25", "a.mp4", { num: "25", den: "1" });
    const project = {
      protocolVersion: "1",
      projectId: "proj-still",
      title: "Stills",
      revision: "4",
      baseAssetManifestHash: hash,
      assets: [clip, still],
      plans: [],
      approvals: [],
      jobs: [],
      objectEdits: [],
      latestSeq: "0",
    };

    expect(isStillAsset(still)).toBe(true);
    expect(isStillAsset(clip)).toBe(false);
    // FilmCraft's still default is five seconds; the band floors it to whole
    // frames of whatever grid the sequence is on.
    expect(defaultStillDuration({ num: "25", den: "1" })).toEqual({ num: "5", den: "1" });
    expect(stillClipRange({ num: "24000", den: "1001" })).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "119119", den: "24000" },
    });
    // A still brings no rate: the grid still comes from the first clip that has
    // one, whichever side of the still it sits on.
    const videoThenStill = describeSequence(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "still-1", assetName: "frame.png", range: stillClipRange({ num: "25", den: "1" }) },
    ]);
    expect(videoThenStill.rate).toEqual({ num: "25", den: "1" });
    expect(videoThenStill.clips[1]!.still).toBe(true);
    expect(videoThenStill.clips[1]!.recordRange).toEqual({
      start: { num: "2", den: "1" },
      duration: { num: "5", den: "1" },
    });
    expect(videoThenStill.totalSec).toBe(7);
    const stillFirst = describeSequence(project, [
      { id: "s1", assetId: "still-1", assetName: "frame.png", range: { start: { num: "3", den: "2" }, duration: { num: "1", den: "2" } } },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
    ]);
    expect(stillFirst.rate).toEqual({ num: "25", den: "1" });
    // A still has no in-point to honour: it is held from zero, and its 0.5 s is
    // floored to the 12 whole frames of the grid.
    expect(stillFirst.clips[0]!.sourceRange).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "12", den: "25" },
    });
    // A slideshow has no rate of its own, so it is laid out on the shared still
    // grid the renderer loops the picture at.
    const slideshow = describeSequence(project, [
      { id: "s1", assetId: "still-1", assetName: "frame.png", range: stillClipRange({ num: "30", den: "1" }) },
      { id: "s2", assetId: "still-1", assetName: "frame.png", range: stillClipRange({ num: "30", den: "1" }) },
    ]);
    expect(slideshow.rate).toEqual({ num: "30", den: "1" });
    expect(slideshow.totalSec).toBe(10);
    expect(slideshow.clips.map((entry) => entry.frameCount)).toEqual(["150", "150"]);

    // The plan the band submits: the still is one trim carrying its own record
    // range and a source range that starts at zero, no audio operation (a still
    // has no sound) and a dissolve across its cut.
    const draft = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        {
          id: "s2",
          assetId: "still-1",
          assetName: "frame.png",
          range: stillClipRange({ num: "25", den: "1" }),
          fadeIn: "0.5",
          gainMilli: "-6000",
        },
      ],
      "视频接静帧",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
    );
    expect(draft.trimOperations.map((op) => [op.clipId, op.sourceRange, op.recordRange])).toEqual([
      [
        "clip-seq-1",
        { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      ],
      [
        "clip-seq-2",
        { start: { num: "0", den: "1" }, duration: { num: "5", den: "1" } },
        { start: { num: "2", den: "1" }, duration: { num: "5", den: "1" } },
      ],
    ]);
    // The picture fade stays on the trim even though the still has no audio (and
    // the 0.5 s typed length is the 12 frames the grid can hold).
    expect(draft.trimOperations[1]!.fadeIn).toEqual({ num: "12", den: "25" });
    expect(draft.audioOperations).toEqual([]);
    // A slow dissolve out of a photograph is allowed: the still never blocks the
    // transition with a missing rate or a missing audio stream.
    expect(draft.transitionOperations.map((op) => [op.clipId, op.kind])).toEqual([
      ["clip-seq-2", "crossfade"],
    ]);

    // The sound takes a named curve across each cut (FilmCraft's audio
    // transitions): equal power is authored, the linear default is not written.
    expect(audioCurveFor("constantGain")).toBe("constantGain");
    expect(audioCurveFor("constantPower")).toBe("constantPower");
    expect(() => audioCurveFor("exp")).toThrow(/未知的转场音频曲线/);
    const equalPower = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      ],
      "等功率转场",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" }, audioCurve: "constantPower" } },
    );
    expect(equalPower.transitionOperations[0]!.audioCurve).toBe("constantPower");
    const linear = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      ],
      "等增益转场",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" }, audioCurve: "constantGain" } },
    );
    expect(linear.transitionOperations[0]!.audioCurve).toBeUndefined();

    // The swept looks are their own kinds, carried as written: the renderer is
    // what maps them onto xfade, the plan keeps the editor's word for it.
    for (const kind of ["wipe", "slide", "fadeWhite"] as const) {
      const swept = buildSequenceDraft(
        project,
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        ],
        `转场 ${kind}`,
        { transition: { kind, duration: { num: "2", den: "5" } } },
      );
      expect(swept.transitionOperations[0]!.kind).toBe(kind);
    }
    expect(draft.transitionOperations[0]!.leftClipId).toBe("clip-seq-1");
  });

  it("lays sequence clips on one frame grid and builds a dense multi-segment plan", () => {
    const hash = "c".repeat(64);
    const video = (uid: string, rate: { num: string; den: string }) => ({
      streamUid: uid,
      streamIndex: 0,
      kind: "video" as const,
      codec: "h264",
      width: 640,
      height: 360,
      averageRate: rate,
      timeBase: { num: "1", den: rate.num },
      disposition: {},
    });
    const audio = {
      streamUid: "a0",
      streamIndex: 1,
      kind: "audio" as const,
      codec: "aac",
      channels: 2,
      timeBase: { num: "1", den: "48000" },
      disposition: {},
    };
    const asset = (
      assetId: string,
      name: string,
      rate: { num: string; den: string } | null,
      withAudio = true,
    ) => ({
      assetId,
      original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
      displayName: name,
      streams: [
        ...(rate ? [video("v0", rate)] : [{ ...video("v0", { num: "1", den: "25" }), averageRate: undefined }]),
        ...(withAudio ? [audio] : []),
      ],
      presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
      probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
      sourceNeverWritable: true,
    });
    const project = {
      protocolVersion: "1",
      projectId: "proj-seq",
      title: "Sequence",
      revision: "3",
      baseAssetManifestHash: hash,
      assets: [asset("a-25", "a.mp4", { num: "25", den: "1" }), asset("b-30", "b.mp4", { num: "30", den: "1" })],
      plans: [],
      approvals: [],
      jobs: [],
      objectEdits: [],
      latestSeq: "0",
    };

    // Whole-frame durations survive untouched and tile the record timeline from zero.
    const two = describeSequence(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "b-30", assetName: "b.mp4", range: readTrimRange("1", "1.4") },
    ]);
    expect(two.rate).toEqual({ num: "25", den: "1" });
    expect(two.clips[0]!.recordRange).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "2", den: "1" },
    });
    expect(two.clips[1]!.recordRange).toEqual({
      start: { num: "2", den: "1" },
      duration: { num: "7", den: "5" },
    });
    expect(two.clips[1]!.aligned).toBe(false);
    expect(two.totalSec).toBe(3.4);
    expect(two.clips[0]!.frameCount).toBe("50");
    expect(two.clips[1]!.frameCount).toBe("35");

    // A duration off the sequence grid is floored to whole frames (0.51s@25 -> 12 frames).
    expect(alignDurationToGrid(readTrimRange("0", "0.51").duration, { num: "25", den: "1" })).toEqual({
      num: "12",
      den: "25",
    });
    const mixed = describeSequence(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "b-30", assetName: "b.mp4", range: readTrimRange("0", "0.51") },
    ]);
    expect(mixed.clips[1]!.aligned).toBe(true);
    expect(mixed.clips[1]!.recordRange).toEqual({
      start: { num: "2", den: "1" },
      duration: { num: "12", den: "25" },
    });
    expect(mixed.totalSec).toBe(2.48);

    const draft = buildSequenceDraft(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "b-30", assetName: "b.mp4", range: readTrimRange("1", "1.4") },
      { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("2", "1") },
    ], "三段串联");
    expect(draft.preferredDeterministicBackendId).toBe("ffmpeg");
    expect(draft.baseTimelineRevision).toBe("3");
    expect(draft.trimOperations.map((op) => op.order)).toEqual(["1", "2", "3"]);
    expect(draft.trimOperations.map((op) => op.clipId)).toEqual(["clip-seq-1", "clip-seq-2", "clip-seq-3"]);
    expect(draft.trimOperations.map((op) => op.source.streamUid)).toEqual(["v0", "v0", "v0"]);
    expect(draft.trimOperations.map((op) => op.recordRange.start)).toEqual([
      { num: "0", den: "1" },
      { num: "2", den: "1" },
      { num: "17", den: "5" },
    ]);
    // recordRange durations are exactly the sourceRange durations: no retiming.
    for (const op of draft.trimOperations) {
      expect(op.recordRange.duration).toEqual(op.sourceRange.duration);
    }

    expect(() => buildSequenceDraft(project, [], "空序列")).toThrow();
    // Any clip can establish the grid, not just the first one: a VFR head is
    // conformed onto the grid the next clip brings, which is the whole point of
    // naming a sequence frame rate (the renderer re-times it with `fps`).
    const vfrLed = describeSequence(
      { ...project, assets: [asset("vfr", "vfr.mp4", null), asset("b-30", "b.mp4", { num: "30", den: "1" })] },
      [
        { id: "s1", assetId: "vfr", assetName: "vfr.mp4", range: readTrimRange("0", "1") },
        { id: "s2", assetId: "b-30", assetName: "b.mp4", range: readTrimRange("0", "1") },
      ],
    );
    expect(vfrLed.rate).toEqual({ num: "30", den: "1" });
    expect(vfrLed.totalSec).toBe(2);
    // A sequence with no rated clip and no still still refuses: there is nothing
    // to lay the segments on.
    expect(() =>
      describeSequence(
        { ...project, assets: [asset("vfr", "vfr.mp4", null)] },
        [
          { id: "s1", assetId: "vfr", assetName: "vfr.mp4", range: readTrimRange("0", "1") },
          { id: "s2", assetId: "vfr", assetName: "vfr.mp4", range: readTrimRange("0", "1") },
        ],
      ),
    ).toThrow(/恒定帧率/);
    expect(() =>
      buildSequenceDraft(project, [
        { id: "s1", assetId: "missing", assetName: "gone.mp4", range: readTrimRange("0", "1") },
      ], "丢失素材"),
    ).toThrow(/不在项目中/);

    // A 0.4 s crossfade lands on each cut and is clamped to half of a short neighbour.
    const crossfaded = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("1", "1.4") },
      ],
      "淡化串联",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
    );
    expect(crossfaded.transitionOperations).toEqual([
      {
        opId: "tr-seq-1",
        order: "1",
        trackId: "v1",
        clipId: "clip-seq-2",
        leftClipId: "clip-seq-1",
        rightClipId: "clip-seq-2",
        kind: "crossfade",
        duration: { num: "2", den: "5" },
      },
    ]);
    // Half of the shorter side wins: a 0.4 s clip only allows a 0.2 s crossfade.
    const clamped = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "0.4") },
      ],
      "短片段淡化",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
    );
    expect(clamped.transitionOperations[0]!.duration).toEqual({ num: "1", den: "5" });
    // The kind is carried to every cut unchanged: same clamp, different pixels.
    const dipToBlack = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("1", "1.4") },
      ],
      "黑场串联",
      { transition: { kind: "fade", duration: { num: "2", den: "5" } } },
    );
    expect(dipToBlack.transitionOperations).toEqual([
      { ...crossfaded.transitionOperations[0]!, kind: "fade" },
    ]);
    // No transition is an explicit choice, not an empty duration.
    expect(
      buildSequenceDraft(
        project,
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1") },
        ],
        "硬切",
        { transition: null },
      ).transitionOperations,
    ).toEqual([]);

    // Crossfades need one rate and one audio stream on every segment.
    expect(() =>
      buildSequenceDraft(
        project,
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "b-30", assetName: "b.mp4", range: readTrimRange("0", "1.4") },
        ],
        "混帧率淡化",
        { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
      ),
    ).toThrow(/同帧率/);
    expect(() =>
      buildSequenceDraft(
        { ...project, assets: [asset("a-25", "a.mp4", { num: "25", den: "1" }), asset("silent", "silent.mp4", { num: "25", den: "1" }, false)] },
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "silent", assetName: "silent.mp4", range: readTrimRange("0", "1") },
        ],
        "无声淡化",
        { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
      ),
    ).toThrow(/音频流/);

    // Clip gain and mute become one audio operation per changed clip, ranges untouched.
    expect(nextSequenceGain(undefined)).toBe("-6000");
    expect(nextSequenceGain("-6000")).toBe("-12000");
    expect(nextSequenceGain("-24000")).toBe("0");
    expect(formatGainDb("-6000")).toBe("-6");
    const gained = buildSequenceDraft(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), gainMilli: "-6000" },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("1", "1"), muted: true },
      { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("2", "1") },
    ], "增益串联");
    expect(gained.audioOperations).toHaveLength(2);
    expect(gained.audioOperations[0]).toMatchObject({
      opId: "audio-seq-1",
      order: "1",
      trackId: "v1",
      clipId: "clip-seq-1",
      gainMilli: "-6000",
      mute: false,
      source: { streamUid: "a0" },
    });
    expect(gained.audioOperations[0]!.recordRange).toEqual(gained.trimOperations[0]!.recordRange);
    expect(gained.audioOperations[0]!.sourceRange).toEqual(gained.trimOperations[0]!.sourceRange);
    expect(gained.audioOperations[1]).toMatchObject({
      opId: "audio-seq-2",
      clipId: "clip-seq-2",
      gainMilli: "0",
      mute: true,
    });
    expect(() =>
      buildSequenceDraft(
        { ...project, assets: [asset("a-25", "a.mp4", { num: "25", den: "1" }), asset("silent", "silent.mp4", { num: "25", den: "1" }, false)] },
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "silent", assetName: "silent.mp4", range: readTrimRange("0", "1"), muted: true },
        ],
        "无声静音",
      ),
    ).toThrow(/音频流/);

    // Reordering swaps slots in place; the record ranges then follow the new order.
    const ordered = moveSequenceClip(
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1") },
        { id: "s2", assetId: "a-25", assetName: "b.mp4", range: readTrimRange("0", "2") },
        { id: "s3", assetId: "a-25", assetName: "c.mp4", range: readTrimRange("0", "3") },
      ],
      "s3",
      -1,
    );
    expect(ordered.map((clip) => clip.id)).toEqual(["s1", "s3", "s2"]);
    // Moving past either end is a no-op instead of dropping a clip.
    expect(moveSequenceClip(ordered, "s1", -1).map((clip) => clip.id)).toEqual(["s1", "s3", "s2"]);
    expect(moveSequenceClip(ordered, "s2", 1).map((clip) => clip.id)).toEqual(["s1", "s3", "s2"]);
    expect(moveSequenceClip(ordered, "unknown", 1).map((clip) => clip.id)).toEqual(["s1", "s3", "s2"]);
    const reordered = buildSequenceDraft(
      project,
      [
        { id: "b", assetId: "a-25", assetName: "b.mp4", range: readTrimRange("1", "1") },
        { id: "a", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      ],
      "顺序调整",
    );
    expect(reordered.trimOperations.map((op) => op.clipId)).toEqual(["clip-seq-1", "clip-seq-2"]);
    expect(reordered.trimOperations.map((op) => op.recordRange.start)).toEqual([
      { num: "0", den: "1" },
      { num: "1", den: "1" },
    ]);

    // Captions tile program time: a 0.4 s crossfade pulls the second cue 0.4 s earlier.
    const captioned = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), captions: [{ text: "开场白" }] },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1.6"), captions: [{ text: "  第二句  " }] },
      ],
      "字幕串联",
      {
        transition: { kind: "crossfade", duration: { num: "2", den: "5" } },
        captions: { mode: "metadata" },
      },
    );
    expect(captioned.transitionOperations).toHaveLength(1);
    expect(captioned.subtitleOperations.map((cue) => cue.text)).toEqual(["开场白", "第二句"]);
    // Blank captions never become cues.
    const partiallyCaptioned = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), captions: [{ text: "开场白" }] },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1"), captions: [{ text: "   " }] },
        { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1"), captions: [{ text: "收尾" }] },
      ],
      "部分字幕",
      { captions: { mode: "metadata" } },
    );
    expect(partiallyCaptioned.subtitleOperations.map((cue) => cue.text)).toEqual(["开场白", "收尾"]);
    expect(partiallyCaptioned.subtitleOperations.map((cue) => cue.clipId)).toEqual([
      "clip-seq-1",
      "clip-seq-3",
    ]);
    // A cue is a span, not a whole clip: one shot can carry two lines that do not
    // overlap, exactly like two FilmCraft cues on the same stretch of picture.
    const twoInOneShot = buildSequenceDraft(
      project,
      [
        {
          id: "s1",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          captions: [
            { text: "前半句", fromSec: "0", toSec: "1" },
            { text: "后半句", fromSec: "1", toSec: "1.8" },
          ],
        },
      ],
      "同镜头两句",
      { captions: { mode: "metadata" } },
    );
    expect(twoInOneShot.subtitleOperations.map((cue) => cue.text)).toEqual(["前半句", "后半句"]);
    expect(twoInOneShot.subtitleOperations.map((cue) => cue.range)).toEqual([
      { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
      { start: { num: "1", den: "1" }, duration: { num: "4", den: "5" } },
    ]);
    // Blank edges mean the clip's own slot; a blank `to` still ends at the cut.
    const openEnds = buildSequenceDraft(
      project,
      [
        {
          id: "s1",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          captions: [{ text: "整段" }],
        },
        {
          id: "s2",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "1"),
          captions: [{ text: "半段", fromSec: "0.25" }],
        },
      ],
      "缺省边界",
      { captions: { mode: "metadata" } },
    );
    expect(openEnds.subtitleOperations.map((cue) => cue.range)).toEqual([
      { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      { start: { num: "9", den: "4" }, duration: { num: "3", den: "4" } },
    ]);
    // A line may run past its own clip: FilmCraft's cue list knows nothing of clip
    // boundaries, so "draw while the next shot is still speaking" is legal here too.
    const crossing = buildSequenceDraft(
      project,
      [
        {
          id: "s1",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          captions: [{ text: "跨过剪辑点", toSec: "2.6" }],
        },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1") },
      ],
      "跨切点字幕",
      { captions: { mode: "metadata" } },
    );
    expect(crossing.subtitleOperations).toHaveLength(1);
    expect(crossing.subtitleOperations[0]!.range).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "13", den: "5" },
    });
    // Cue ids and order follow the program clock across clips, not the clip index,
    // so a plan keeps a stable sequence even when a shot carries several lines.
    expect(openEnds.subtitleOperations.map((cue) => [cue.opId, cue.order, cue.cueId])).toEqual([
      ["caption-seq-1", "1", "cue-seq-1"],
      ["caption-seq-2", "2", "cue-seq-2"],
    ]);
    // Ranges that cannot exist are refused with the line named, not silently
    // dropped: a typo in one of five lines must not vanish from the render.
    const oneShot = (lines: { text: string; fromSec?: string; toSec?: string }[]) => [
      {
        id: "s1",
        assetId: "a-25",
        assetName: "a.mp4",
        range: readTrimRange("0", "2"),
        captions: lines,
      },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1") },
    ];
    expect(() =>
      buildSequenceDraft(project, oneShot([{ text: "越界起点", fromSec: "2.5" }]), "越界", {
        captions: { mode: "metadata" },
      }),
    ).toThrow(/第 1 段第 1 句的起点超出了本段时长/);
    expect(() =>
      buildSequenceDraft(project, oneShot([{ text: "倒置", fromSec: "1", toSec: "1" }]), "倒置", {
        captions: { mode: "metadata" },
      }),
    ).toThrow(/第 1 段第 1 句的终点必须晚于起点/);
    expect(() =>
      buildSequenceDraft(project, oneShot([{ text: "越过片尾", toSec: "9" }]), "越过片尾", {
        captions: { mode: "metadata" },
      }),
    ).toThrow(/第 1 段第 1 句的终点超出了成片结尾/);
    expect(() =>
      buildSequenceDraft(project, oneShot([{ text: "坏数字", fromSec: "一秒" }]), "坏数字", {
        captions: { mode: "metadata" },
      }),
    ).toThrow(/第 1 段第 1 句的起点请填非负秒数/);
    expect(() =>
      buildSequenceDraft(
        project,
        oneShot(Array.from({ length: 9 }, (_unused, index) => ({ text: `第${index + 1}句` }))),
        "太多句",
        { captions: { mode: "metadata" } },
      ),
    ).toThrow(/一段最多 8 句/);
    // FilmCraft's caption track refuses overlapping cues, so two lines that would
    // draw at the same instant are refused with both lines named.
    expect(() =>
      buildSequenceDraft(
        project,
        oneShot([
          { text: "长句", toSec: "1.5" },
          { text: "压上来", fromSec: "1" },
        ]),
        "重叠",
        { captions: { mode: "metadata" } },
      ),
    ).toThrow(/在成片里重叠了/);
    // A line that runs past the cut into the next shot's line is the same clash
    // seen from the other clip, so it is caught too.
    expect(() =>
      buildSequenceDraft(
        project,
        [
          {
            id: "s1",
            assetId: "a-25",
            assetName: "a.mp4",
            range: readTrimRange("0", "2"),
            captions: [{ text: "跨过去", toSec: "2.6" }],
          },
          {
            id: "s2",
            assetId: "a-25",
            assetName: "a.mp4",
            range: readTrimRange("0", "1"),
            captions: [{ text: "紧接着" }],
          },
        ],
        "跨段重叠",
        { captions: { mode: "metadata" } },
      ),
    ).toThrow(/第 2 段第 1 句与第 1 段第 1 句在成片里重叠了/);
    // Cues are emitted in program order even when the lines were typed in another
    // order, because the sidecar and the burn-in graph both assume sorted cues.
    const sortedCues = buildSequenceDraft(
      project,
      [
        {
          id: "s1",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          captions: [
            { text: "后说", fromSec: "1" },
            { text: "先说", toSec: "0.8" },
          ],
        },
      ],
      "按成片排序",
      { captions: { mode: "metadata" } },
    );
    expect(sortedCues.subtitleOperations.map((cue) => cue.text)).toEqual(["先说", "后说"]);
    expect(sortedCues.subtitleOperations.map((cue) => [cue.opId, cue.order])).toEqual([
      ["caption-seq-1", "1"],
      ["caption-seq-2", "2"],
    ]);
    // Program time: cue 1 [0, 1.6), cue 2 [1.6, 3.2) after the first cut's 0.4 s overlap.
    expect(captioned.subtitleOperations[0]).toMatchObject({
      opId: "caption-seq-1",
      order: "1",
      trackId: "v1",
      clipId: "clip-seq-1",
      cueId: "cue-seq-1",
      mode: "metadata",
    });
    expect(captioned.subtitleOperations[0]!.range).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "8", den: "5" },
    });
    expect(captioned.subtitleOperations[1]!.range).toEqual({
      start: { num: "8", den: "5" },
      duration: { num: "8", den: "5" },
    });
    // Without a crossfade the cues tile the record timeline unchanged.
    const plainCues = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), captions: [{ text: "一" }] },
        { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1"), captions: [{ text: "二" }] },
      ],
      "无转场字幕",
      { captions: { mode: "burn-in" } },
    );
    expect(plainCues.subtitleOperations.map((cue) => cue.range)).toEqual([
      { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      { start: { num: "2", den: "1" }, duration: { num: "1", den: "1" } },
    ]);
    expect(plainCues.subtitleOperations[0]!.mode).toBe("burn-in");
    // A style rides only on burned-in cues; the metadata sidecar is styled by the
    // player, and the plan schema rejects the combination.
    expect(plainCues.subtitleOperations[0]!.style).toBeUndefined();
    const styledCues = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), captions: [{ text: "一" }] },
      ],
      "烧录样式",
      { captions: { mode: "burn-in", style: { anchor: "top", size: "large" } } },
    );
    expect(styledCues.subtitleOperations[0]!.style).toEqual({ anchor: "top", size: "large" });
    // Colour and outline ride the same style object, and a style that names only
    // placement is left to the renderer's white + hairline defaults.
    const colouredCues = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), captions: [{ text: "黄字" }] },
      ],
      "黄字粗边",
      {
        captions: {
          mode: "burn-in",
          style: { anchor: "bottom", size: "medium", color: "yellow", outline: "thick" },
        },
      },
    );
    expect(colouredCues.subtitleOperations[0]!.style).toEqual({
      anchor: "bottom",
      size: "medium",
      color: "yellow",
      outline: "thick",
    });
    expect(captioned.subtitleOperations[0]!.style).toBeUndefined();

    // The A1 strip is a track operation on the mixed program, not a per-clip gain:
    // unmuting a clip later must not resurrect audio the track silenced.
    const twoClips = [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1.6") },
    ];
    const trackFader = buildSequenceDraft(project, twoClips, "推子", {
      audioTrack: { gainMilli: "-12000", mute: false },
    });
    expect(trackFader.audioTrackOperations).toEqual([
      { opId: "atrack-seq-1", order: "1", trackId: "v1", gainMilli: "-12000", mute: false },
    ]);
    // A muted strip reports unity so the mute is not silently carried as a gain.
    expect(
      buildSequenceDraft(project, twoClips, "静音", {
        audioTrack: { gainMilli: "-6000", mute: true },
      }).audioTrackOperations,
    ).toEqual([{ opId: "atrack-seq-1", order: "1", trackId: "v1", gainMilli: "0", mute: true }]);
    // Unity + unmuted is no operation at all, so plans stay hash-stable.
    expect(
      buildSequenceDraft(project, twoClips, "原样", {
        audioTrack: { gainMilli: "0", mute: false },
      }).audioTrackOperations,
    ).toBeUndefined();
    expect(() =>
      buildSequenceDraft(project, twoClips, "越界", {
        audioTrack: { gainMilli: "60001", mute: false },
      }),
    ).toThrow(/60 dB/);

    // A clip's source window is editable field by field; the daemon still owns the
    // real bounds, so only shape errors are refused here.
    const source = { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") };
    const retimed = updateSequenceRange(source, { start: "0.5" });
    expect(retimed.range).toEqual({
      start: { num: "5", den: "10" },
      duration: { num: "2", den: "1" },
    });
    expect(updateSequenceRange(retimed, { duration: "1.2" }).range.duration).toEqual({
      num: "12",
      den: "10",
    });
    expect(() => updateSequenceRange(source, { duration: "0" })).toThrow(/大于零/);
    expect(() => updateSequenceRange(source, { start: "-1" })).toThrow(/非负|负数|不能为负/);
    expect(rangeSeconds({ num: "7", den: "5" })).toBe("1.40");

    // Transition length is authored, bounded, and quantised to hundredths.
    expect(parseTransitionSeconds("0.4")).toEqual({ num: "40", den: "100" });
    expect(parseTransitionSeconds("0.65")).toEqual({ num: "65", den: "100" });
    expect(() => parseTransitionSeconds("0")).toThrow(/正数/);
    expect(() => parseTransitionSeconds("2.5")).toThrow(/0.1–2/);
    // Whatever the keystroke, the renderer still floors to the sequence grid.
    const shortTransition = buildSequenceDraft(project, twoClips, "短转场", {
      transition: { kind: "crossfade", duration: parseTransitionSeconds("0.5") },
    });
    // 0.5 s is 12.5 frames at 25 fps: the band floors it to 12 frames (0.48 s).
    expect(shortTransition.transitionOperations[0]!.duration).toEqual({ num: "12", den: "25" });
    // Delivery size is a sequence property, not a side effect of clip order;
    // "原素材" keeps the daemon default so no plan grows an empty field.
    const portrait = buildSequenceDraft(project, twoClips, "竖屏", {
      outputFrame: outputFrameFor("portrait"),
    });
    expect(portrait.outputFrame).toEqual({ width: 1080, height: 1920 });
    expect(
      buildSequenceDraft(project, twoClips, "原素材", { outputFrame: outputFrameFor("source") })
        .outputFrame,
    ).toBeUndefined();
    expect(outputFrameFor("1080p")).toEqual({ width: 1920, height: 1080 });
    expect(() => outputFrameFor("70mm")).toThrow(/未知的成片尺寸/);
    // How the picture fills that frame is authored too (FilmCraft's
    // `ExportSettings.scaling`): the band's key maps to the plan's name, and the
    // default letterbox never enters the plan.
    expect(outputScalingFor("fit")).toBeUndefined();
    expect(outputScalingFor("fill")).toBe("scaleToFill");
    expect(outputScalingFor("stretch")).toBe("stretchToFill");
    expect(() => outputScalingFor("squash")).toThrow(/未知的成片铺满方式/);
    expect(
      buildSequenceDraft(project, twoClips, "裁满", {
        outputFrame: outputFrameFor("portrait"),
        scaling: outputScalingFor("fill"),
      }).outputScaling,
    ).toBe("scaleToFill");
    expect(
      buildSequenceDraft(project, twoClips, "信箱", {
        outputFrame: outputFrameFor("portrait"),
        scaling: outputScalingFor("fit"),
      }).outputScaling,
    ).toBeUndefined();
    // Without an authored frame there is nothing to fill, so the band's choice
    // stays out of the plan instead of describing a frame that is not there.
    // …and what the file *is* is a fourth (FilmCraft's `Format::is_audio_only()`):
    // the default stays a video file, only 纯音频 writes the field.
    expect(outputMediaFor("video")).toBeUndefined();
    expect(outputMediaFor("audio")).toBe("audio");
    expect(() => outputMediaFor("gif")).toThrow(/未知的交付介质/);
    expect(
      buildSequenceDraft(project, twoClips, "只要声音", { media: outputMediaFor("audio") })
        .outputMedia,
    ).toBe("audio");
    expect(buildSequenceDraft(project, twoClips, "视频").outputMedia).toBeUndefined();
    // The delivery rate is a third one (FilmCraft's `ExportSettings.frame_rate`,
    // "None = Match Source"): the file is re-timed, the program is not.
    expect(outputRateFor("grid")).toBeUndefined();
    expect(outputRateFor("30")).toEqual({ num: "30", den: "1" });
    expect(outputRateFor("24")).toEqual({ num: "24", den: "1" });
    expect(() => outputRateFor("23.976")).toThrow(/未知的交付帧率/);
    expect(
      buildSequenceDraft(project, twoClips, "交付 30p", { deliveryRate: outputRateFor("30") })
        .outputRate,
    ).toEqual({ num: "30", den: "1" });
    // Following the grid writes nothing, so an untouched plan keeps its hash.
    expect(
      buildSequenceDraft(project, twoClips, "跟随栅格", { deliveryRate: outputRateFor("grid") })
        .outputRate,
    ).toBeUndefined();
    // Sound is a delivery decision too (FilmCraft's `include_audio`): the default
    // keeps the stream, only a silent delivery writes the field.
    expect(buildSequenceDraft(project, twoClips, "有声").includeAudio).toBeUndefined();
    expect(
      buildSequenceDraft(project, twoClips, "有声", { audio: true }).includeAudio,
    ).toBeUndefined();
    expect(
      buildSequenceDraft(project, twoClips, "静音", { audio: false }).includeAudio,
    ).toBe(false);
    expect(
      buildSequenceDraft(project, twoClips, "原素材+裁满", {
        outputFrame: outputFrameFor("source"),
        scaling: outputScalingFor("fill"),
      }).outputScaling,
    ).toBeUndefined();

    // Picture-in-picture is a v2 trim (corner offsets) plus a v2 transform
    // (size), dense from program zero because the overlay track is composited
    // from its own start.
    const pipClip = { id: "pip-1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1") };
    const pip = buildSequenceDraft(project, twoClips, "画中画", {
      overlay: { clip: pipClip, corner: "br", sizePercent: 33, start: "0" },
    });
    const overlayTrim = pip.trimOperations.find((op) => op.trackId === "v2")!;
    expect(overlayTrim.recordRange).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "1", den: "1" },
    });
    // 640x360 frame: 33% of the width floors to an even 210, the 16:9 source
    // keeps its aspect within a pixel, and the 2.5% margin is an even 16.
    expect(overlayTrim.overlayX).toBe("414");
    expect(overlayTrim.overlayY).toBe("226");
    const overlayTransform = pip.transformOperations.find((op) => op.trackId === "v2")!;
    expect(overlayTransform.clipId).toBe("clip-overlay-1");
    expect(overlayTransform.scale).toEqual({ width: "210", height: "118" });
    // The top-left corner is the margin on both axes.
    const topLeft = buildSequenceDraft(project, twoClips, "左上", {
      overlay: { clip: pipClip, corner: "tl", sizePercent: 50, start: "0" },
    });
    expect(topLeft.trimOperations.find((op) => op.trackId === "v2")!.overlayX).toBe("16");
    expect(topLeft.trimOperations.find((op) => op.trackId === "v2")!.overlayY).toBe("16");
    // A card fade is an alpha ramp on the v2 segment, snapped to the grid and kept
    // inside the overlay: 0.5 s in on a 1 s card leaves 0.5 s for the out ramp.
    const fadedPip = buildSequenceDraft(project, twoClips, "画中画淡入", {
      overlay: { clip: pipClip, corner: "br", sizePercent: 33, start: "0", fadeIn: "0.5", fadeOut: "0.25" },
    });
    const fadedTrim = fadedPip.trimOperations.find((op) => op.trackId === "v2")!;
    // 0.5 s floors to 12 frames (0.48 s) and 0.25 s to 6 (0.24 s) on a 25 fps grid.
    expect(fadedTrim.fadeIn).toEqual({ num: "12", den: "25" });
    expect(fadedTrim.fadeOut).toEqual({ num: "6", den: "25" });
    // Authored fades that cannot both fit are clamped: the in-ramp wins the card's
    // length (12 frames on a 0.48 s overlay) and the out-ramp gets what is left.
    const tightPip = buildSequenceDraft(project, twoClips, "画中画淡入过长", {
      overlay: {
        clip: { ...pipClip, range: readTrimRange("0", "0.48") },
        corner: "br",
        sizePercent: 33,
        start: "0",
        fadeIn: "1",
        fadeOut: "1",
      },
    });
    const tightTrim = tightPip.trimOperations.find((op) => op.trackId === "v2")!;
    expect(tightTrim.fadeIn).toEqual({ num: "12", den: "25" });
    expect(tightTrim.fadeOut).toBeUndefined();
    // No authored fade means no field at all, so earlier plans stay byte-identical.
    expect(overlayTrim.fadeIn).toBeUndefined();
    expect(overlayTrim.fadeOut).toBeUndefined();

    // The overlay cannot outlast the program it sits on (2.0 + 1.6 = 3.6 s).
    const longOverlay = buildSequenceDraft(project, twoClips, "超长", {
      overlay: { clip: { ...pipClip, range: readTrimRange("0", "9") }, corner: "br", sizePercent: 25, start: "0" },
    });
    expect(longOverlay.trimOperations.find((op) => op.trackId === "v2")!.recordRange.duration).toEqual({
      num: "18",
      den: "5",
    });
    // The overlay can appear part-way through the program (FilmCraft's
    // `TrackItem.start` on the upper track): floored to the grid, backed off so
    // the clip still fits inside the dissolved program.
    const lateOverlay = buildSequenceDraft(project, twoClips, "延后", {
      overlay: { clip: pipClip, corner: "br", sizePercent: 33, start: "0.55" },
    });
    // 0.55 s floors to 13 frames, not 0.55 s.
    expect(lateOverlay.trimOperations.find((op) => op.trackId === "v2")!.recordRange.start).toEqual({
      num: "13",
      den: "25",
    });
    const tooLate = buildSequenceDraft(project, twoClips, "太晚", {
      overlay: { clip: pipClip, corner: "br", sizePercent: 33, start: "5" },
    });
    const tooLateRange = tooLate.trimOperations.find((op) => op.trackId === "v2")!.recordRange;
    // 3.6 s of program − 1 s of overlay = 2.6 s is the latest legal start.
    expect(tooLateRange.start).toEqual({ num: "13", den: "5" });
    // The overlay window is bounded by what the transitions leave: 2.0 + 1.6
    // with a 0.4 s dissolve is 3.2 s of program, so the same 1 s overlay can
    // start no later than 2.2 s.
    const dissolved = buildSequenceDraft(project, twoClips, "转场后延后", {
      transition: { kind: "crossfade", duration: { num: "2", den: "5" } },
      overlay: { clip: pipClip, corner: "br", sizePercent: 33, start: "5" },
    });
    expect(dissolved.trimOperations.find((op) => op.trackId === "v2")!.recordRange).toEqual({
      start: { num: "11", den: "5" },
      duration: { num: "1", den: "1" },
    });

    // No overlay means no v2 operations at all: the field is authored, not default.
    expect(buildSequenceDraft(project, twoClips, "无叠加").trimOperations).toHaveLength(2);
    expect(nextOverlayCorner("tl")).toBe("tr");
    expect(nextOverlayCorner("br")).toBe("tl");
    expect(nextOverlaySize(50)).toBe(25);
    expect(nextOverlaySize(25)).toBe(33);

    // The razor only cuts strictly inside a clip, keeps the source continuous
    // across the new join, and leaves the fades on the outer edges.
    const razoredClip = {
      id: "s1",
      assetId: "a-25",
      assetName: "a.mp4",
      range: readTrimRange("0", "4"),
      fadeIn: "0.5",
      fadeOut: "0.5",
      captions: [{ text: "一句话" }],
    };
    const razorView = describeSequence(project, [razoredClip]);
    // 1.5 s snaps to the nearest of 25 frames: 38 frames, i.e. 1.52 s.
    const cut = splitSequenceAt(razorView, [], 1.5)!;
    expect(cut.atSeconds).toBe(1.52);
    expect(cut.sequence).toHaveLength(2);
    const [leftHalf, rightHalf] = cut.sequence;
    expect(leftHalf!.range).toEqual({ start: { num: "0", den: "1" }, duration: { num: "38", den: "25" } });
    expect(rightHalf!.range).toEqual({
      start: { num: "38", den: "25" },
      duration: { num: "62", den: "25" },
    });
    // A fade belongs to the outer edge it opened or closed.
    expect(leftHalf!.fadeIn).toBe("0.5");
    expect(leftHalf!.fadeOut).toBe("0");
    expect(rightHalf!.fadeIn).toBe("0");
    expect(rightHalf!.fadeOut).toBe("0.5");
    // The middle join is a hard cut, and the words stay with the left half.
    expect(rightHalf!.transitionIn).toBe(false);
    expect(leftHalf!.captions).toEqual([{ text: "一句话" }]);
    expect(rightHalf!.captions).toEqual([]);
    // A line typed inside the right half moves over with its window rebased; a
    // line that starts on the left keeps the cut inside its own span.
    const divided = divideCaptionLines(
      [
        { text: "开头", toSec: "3" },
        { text: "右半", fromSec: "1.8", toSec: "2.5" },
      ],
      1.52,
    );
    expect(divided.left).toEqual([{ text: "开头", toSec: "3" }]);
    expect(divided.right).toEqual([{ text: "右半", fromSec: "0.28", toSec: "0.98" }]);
    // Two lines on one shot survive the cut as two lines, not one.
    expect(countSequenceCaptions(cut.sequence)).toBe(1);
    // The halves still tile the same program length.
    expect(describeSequence(project, cut.sequence).totalSec).toBe(4);
    // Clip edges are already cuts: nothing to do there, and off-grid times floor.
    expect(splitSequenceAt(razorView, [], 0)).toBeNull();
    expect(splitSequenceAt(razorView, [], 4)).toBeNull();
    expect(splitSequenceAt(razorView, [], 5)).toBeNull();
    expect(splitSequenceAt(razorView, [], 1.53)!.sequence[0]!.range.duration).toEqual({
      num: "38",
      den: "25",
    });
    // With a dissolve the program clock moves: 2.0 + 1.6 with a 0.4 s crossfade
    // puts clip 2 at 1.6 s, so 2.0 s is 0.4 s into it.
    const razoredWithDissolve = razorSequence(project, twoClips, 2, {
      kind: "crossfade",
      duration: { num: "2", den: "5" },
    })!;
    expect(razoredWithDissolve.index).toBe(1);
    expect(razoredWithDissolve.sequence[1]!.range).toEqual({
      start: { num: "0", den: "1" },
      duration: { num: "2", den: "5" },
    });
    expect(razoredWithDissolve.sequence[2]!.range).toEqual({
      start: { num: "2", den: "5" },
      duration: { num: "6", den: "5" },
    });

    // Transitions are per cut: switching one join off leaves the others alone.
    const three = [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionIn: false },
      { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
    ];
    const perCut = buildSequenceDraft(project, three, "逐切点", {
      transition: { kind: "crossfade", duration: { num: "2", den: "5" } },
    });
    expect(perCut.transitionOperations.map((op) => op.opId)).toEqual(["tr-seq-2"]);
    expect(perCut.transitionOperations[0]!.leftClipId).toBe("clip-seq-2");
    // A join can also carry its own kind: dissolve at one cut, dip through black
    // at the next, hard cut at the third.
    const mixedCuts = buildSequenceDraft(
      project,
      [
        ...three.slice(0, 2),
        { ...three[2]!, transitionIn: "fade" as const },
        { id: "s4", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionIn: false },
      ].map((clip, index) => (index === 1 ? { ...clip, transitionIn: "crossfade" as const } : clip)),
      "混排种类",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
    );
    expect(mixedCuts.transitionOperations.map((op) => [op.opId, op.kind])).toEqual([
      ["tr-seq-1", "crossfade"],
      ["tr-seq-2", "fade"],
    ]);
    // Each cut also keeps its own length (FilmCraft stores `duration` on every
    // `Transition`): here the joins are 0.8 s and 0.1 s while the band says 0.4 s,
    // and the 0.1 s floors to two 25 fps frames.
    const perCutLengths = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        {
          id: "s2",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          transitionLength: "0.8",
        },
        {
          id: "s3",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "2"),
          transitionLength: "0.1",
        },
      ],
      "逐点时长",
      { transition: { kind: "crossfade", duration: { num: "2", den: "5" } } },
    );
    expect(perCutLengths.transitionOperations.map((op) => [op.clipId, op.duration])).toEqual([
      ["clip-seq-2", { num: "4", den: "5" }],
      ["clip-seq-3", { num: "2", den: "25" }],
    ]);
    // The band prints what this planner returns, so an empty or unreadable field
    // has to mean "follow the band" here too — and a longer cut is clamped to half
    // of its neighbours, never to a length that would swallow one.
    const lengthView = describeSequence(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionLength: "   " },
      { id: "s4", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionLength: "abc" },
      { id: "s5", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionLength: "0.8" },
    ]);
    const bandFrames = transitionLengthFrames("0.4", 0n, lengthView.rate);
    expect(bandFrames).toBe(10n);
    expect(
      planSequenceCuts(lengthView.clips, lengthView.rate, "crossfade", bandFrames).map((cut) => [
        cut.index,
        cut.frames.toString(),
        cut.seconds,
      ]),
    ).toEqual([
      [1, "10", 0.4],
      [2, "10", 0.4],
      [3, "10", 0.4],
      [4, "20", 0.8],
    ]);
    // A cut switched off contributes no length, so the dissolved program (what the
    // overlay window is bounded by) is the sum of the remaining cuts.
    const hardSecond = describeSequence(project, [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
      { id: "s2", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionIn: false },
      { id: "s3", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2"), transitionLength: "0.8" },
    ]);
    expect(
      planSequenceCuts(hardSecond.clips, hardSecond.rate, "crossfade", bandFrames).map((cut) => cut.index),
    ).toEqual([2]);

    // The dissolved program is 6.0 − 0.4 = 5.6 s, and cues follow that clock.
    const perCutCues = buildSequenceDraft(
      project,
      three.map((clip, index) => ({ ...clip, captions: [{ text: `第${index + 1}句` }] })),
      "逐切点字幕",
      {
      transition: { kind: "crossfade", duration: { num: "2", den: "5" } },
        captions: { mode: "metadata" },
      },
    );
    // Cue 2 ends where clip 3 starts on the program clock (3.6 s), so the
    // dissolve shortens it — the cue after the dissolved cut still gets its
    // full two seconds.
    expect(perCutCues.subtitleOperations.map((cue) => cue.range)).toEqual([
      { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
      { start: { num: "2", den: "1" }, duration: { num: "8", den: "5" } },
      { start: { num: "18", den: "5" }, duration: { num: "2", den: "1" } },
    ]);

    // Fades are authored per clip: the picture and its sound get the same pair,
    // floored to the grid, and the two never overlap.
    const fadeClip = (fadeIn?: string, fadeOut?: string) => [
      { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "1"), fadeIn, fadeOut },
    ];
    const faded = buildSequenceDraft(project, fadeClip("0.2", "0.5"), "淡化");
    // 0.2 s is 5 frames; 0.5 s floors to 12 frames (0.48 s).
    expect(faded.trimOperations[0]!.fadeIn).toEqual({ num: "1", den: "5" });
    expect(faded.trimOperations[0]!.fadeOut).toEqual({ num: "12", den: "25" });
    expect(faded.audioOperations).toHaveLength(1);
    expect(faded.audioOperations[0]).toMatchObject({
      clipId: "clip-seq-1",
      gainMilli: "0",
      mute: false,
      fadeIn: { num: "1", den: "5" },
      fadeOut: { num: "12", den: "25" },
    });
    // 0.8 s in + 0.5 s out on a 1 s clip: the out only keeps the frames that are
    // left, because overlapping fades would freeze the picture at the tail.
    const cramped = buildSequenceDraft(project, fadeClip("0.8", "0.5"), "挤");
    expect(cramped.trimOperations[0]!.fadeIn).toEqual({ num: "4", den: "5" });
    expect(cramped.trimOperations[0]!.fadeOut).toEqual({ num: "1", den: "5" });
    // No fade means no field and no audio operation.
    expect(buildSequenceDraft(project, fadeClip(), "无").trimOperations[0]!.fadeIn).toBeUndefined();
    expect(buildSequenceDraft(project, fadeClip(), "无").audioOperations).toHaveLength(0);
    expect(nextFadeSeconds(undefined)).toBe("0.2");
    expect(nextFadeSeconds("0.5")).toBe("1");
    expect(nextFadeSeconds("1")).toBe("0");

    // The encoder tier is authored, not a hidden default: "默认" leaves the field
    // out so the daemon's own default stands.
    expect(outputQualityFor("default")).toBeNull();
    expect(outputQualityFor("high")).toBe("high");
    expect(() => outputQualityFor("lossless")).toThrow(/未知的画质档位/);
    expect(
      buildSequenceDraft(project, twoClips, "高画质", { quality: outputQualityFor("high") })
        .outputQuality,
    ).toBe("high");
    expect(buildSequenceDraft(project, twoClips, "默认画质").outputQuality).toBeUndefined();

    // Delivery loudness is authored the same way: `原样` writes nothing, a target
    // rides along as the negative rational the contract carries.
    expect(outputLoudnessFor("off")).toBeNull();
    expect(outputLoudnessFor("-14")).toEqual({ num: "-14", den: "1" });
    expect(outputLoudnessFor("-23")).toEqual({ num: "-23", den: "1" });
    expect(() => outputLoudnessFor("-9")).toThrow(/未知的响度档位/);
    expect(
      buildSequenceDraft(project, twoClips, "网络响度", {
        loudness: outputLoudnessFor("-14"),
      }).outputLufs,
    ).toEqual({ num: "-14", den: "1" });
    expect(buildSequenceDraft(project, twoClips, "原样响度").outputLufs).toBeUndefined();

    // A caption file is the third delivery decision: the option maps to the format
    // the plan carries, and `不导出` writes nothing.
    expect(captionSidecarFor("none")).toBeNull();
    expect(captionSidecarFor("srt")).toBe("srt");
    expect(captionSidecarFor("vtt")).toBe("vtt");
    expect(() => captionSidecarFor("ass")).toThrow(/未知的字幕文件格式/);
    expect(
      buildSequenceDraft(project, twoClips, "字幕文件", {
        captionSidecar: captionSidecarFor("vtt"),
      }).outputCaptionSidecar,
    ).toBe("vtt");
    expect(buildSequenceDraft(project, twoClips, "不导字幕文件").outputCaptionSidecar).toBeUndefined();

    // Keyframes are authored in seconds and reach the plan as frames of the
    // delivered stream, so the same 1 s interval becomes 25 or 30 frames.
    expect(keyframeSecondsFor("auto")).toBeNull();
    expect(keyframeSecondsFor("1")).toBe(1);
    expect(keyframeSecondsFor("4")).toBe(4);
    expect(() => keyframeSecondsFor("3")).toThrow(/未知的关键帧档位/);
    expect(
      buildSequenceDraft(project, twoClips, "关键帧 1s", { keyframeSeconds: 1 })
        .outputKeyframeDistance,
    ).toBe("25");
    expect(
      buildSequenceDraft(project, twoClips, "关键帧 1s@30p", {
        keyframeSeconds: 1,
        deliveryRate: { num: "30", den: "1" },
      }).outputKeyframeDistance,
    ).toBe("30");
    expect(buildSequenceDraft(project, twoClips, "默认关键帧").outputKeyframeDistance).toBeUndefined();

    // A bitrate ceiling is a delivery choice in kbps, written as a string and
    // dropped for a sound-only file, which has no picture to spend it on.
    expect(bitrateCapFor("auto")).toBeNull();
    expect(bitrateCapFor("8000")).toBe(8000);
    expect(() => bitrateCapFor("9")).toThrow(/未知的码率上限档位/);
    expect(
      buildSequenceDraft(project, twoClips, "上限 8M", { maxBitrateKbps: 8000 })
        .outputMaxBitrateKbps,
    ).toBe("8000");
    expect(
      buildSequenceDraft(project, twoClips, "纯音频上限", { maxBitrateKbps: 8000, media: "audio" })
        .outputMaxBitrateKbps,
    ).toBeUndefined();
    expect(buildSequenceDraft(project, twoClips, "不设上限").outputMaxBitrateKbps).toBeUndefined();

    // All-intra is the opposite of spacing keyframes: the draft refuses the pair
    // instead of letting one of them win, and drops the flag for a sound-only file.
    expect(buildSequenceDraft(project, twoClips, "全帧内", { intraOnly: true }).outputIntraOnly).toBe(
      true,
    );
    expect(
      buildSequenceDraft(project, twoClips, "纯音频全帧内", { intraOnly: true, media: "audio" })
        .outputIntraOnly,
    ).toBeUndefined();
    expect(() =>
      buildSequenceDraft(project, twoClips, "全帧内+间隔", { intraOnly: true, keyframeSeconds: 1 }),
    ).toThrow(/全帧内交付每帧都是关键帧/);
    expect(buildSequenceDraft(project, twoClips, "长 GOP").outputIntraOnly).toBeUndefined();

    // The delivered pixel aspect is signalled, never used to resize the frame:
    // a rational pair, dropped for a sound-only delivery.
    expect(pixelAspectFor("auto")).toBeNull();
    expect(pixelAspectFor("4:3")).toEqual({ num: "4", den: "3" });
    expect(() => pixelAspectFor("16:9")).toThrow(/未知的像素比档位/);
    expect(
      buildSequenceDraft(project, twoClips, "变形母版", { pixelAspect: { num: "4", den: "3" } })
        .outputPixelAspect,
    ).toEqual({ num: "4", den: "3" });
    expect(
      buildSequenceDraft(project, twoClips, "纯音频像素比", {
        pixelAspect: { num: "4", den: "3" },
        media: "audio",
      }).outputPixelAspect,
    ).toBeUndefined();
    expect(buildSequenceDraft(project, twoClips, "方形像素").outputPixelAspect).toBeUndefined();

    // The delivered channel count is a fold of the mix (FilmCraft's
    // `AudioSettings.channels`): an authored choice rides in the plan, "跟随混音"
    // leaves it out, and a silent delivery has nothing to fold.
    expect(audioChannelsFor("mix")).toBeNull();
    expect(audioChannelsFor("mono")).toBe("mono");
    expect(audioChannelsFor("stereo")).toBe("stereo");
    expect(() => audioChannelsFor("surround")).toThrow(/未知的声道档位/);
    expect(
      buildSequenceDraft(project, twoClips, "单声道", { channels: "mono" }).outputAudioChannels,
    ).toBe("mono");
    expect(
      buildSequenceDraft(project, twoClips, "静音单声道", { channels: "mono", audio: false })
        .outputAudioChannels,
    ).toBeUndefined();
    expect(buildSequenceDraft(project, twoClips, "跟随混音").outputAudioChannels).toBeUndefined();

    // The declared H.264 level is a level number, not a free integer, and it is
    // dropped for a sound-only delivery (there is no video stream to declare on).
    expect(h264LevelFor("auto")).toBeNull();
    expect(h264LevelFor("41")).toBe(41);
    expect(() => h264LevelFor("43")).toThrow(/未知的 H.264 级别档位/);
    expect(
      buildSequenceDraft(project, twoClips, "级别 4.1", { h264Level: 41 }).outputH264Level,
    ).toBe("41");
    expect(
      buildSequenceDraft(project, twoClips, "纯音频级别", { h264Level: 41, media: "audio" })
        .outputH264Level,
    ).toBeUndefined();
    expect(buildSequenceDraft(project, twoClips, "自动级别").outputH264Level).toBeUndefined();

    // A cut with less than one frame of room is refused, not silently skipped.
    expect(() =>
      buildSequenceDraft(
        project,
        [
          { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
          { id: "s2", assetId: "a-25", assetName: "b.mp4", range: readTrimRange("0", "0.04") },
        ],
        "一帧余量",
        { transition: { kind: "crossfade", duration: parseTransitionSeconds("0.4") } },
      ),
    ).toThrow(/不足一帧/);

    // Framing is a centred crop plus quarter turns: 640x360 → 9:16 keeps the full
    // height and floors the width to an even 200, centred at x=220.
    // 360 * 9/16 = 202.5 → an even 202 wide box; only the size must be even, so
    // the centred offset can land on an odd pixel.
    expect(centeredAspectCrop("9:16", { width: 640, height: 360 })).toEqual({
      x: 219,
      y: 0,
      width: 202,
      height: 360,
    });
    expect(centeredAspectCrop("1:1", { width: 640, height: 360 })).toEqual({
      x: 140,
      y: 0,
      width: 360,
      height: 360,
    });
    expect(centeredAspectCrop("4:5", { width: 640, height: 360 })).toEqual({
      x: 176,
      y: 0,
      width: 288,
      height: 360,
    });
    // A portrait source is already 9:16: the box is the whole frame, and the
    // builder emits no crop at all in that case.
    expect(centeredAspectCrop("9:16", { width: 360, height: 640 })).toEqual({
      x: 0,
      y: 0,
      width: 360,
      height: 640,
    });
    expect(nextSequenceRotation("0")).toBe("90");
    expect(nextSequenceRotation("270")).toBe("0");

    const framed = buildSequenceDraft(
      project,
      [
        { id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") },
        {
          id: "s2",
          assetId: "a-25",
          assetName: "a.mp4",
          range: readTrimRange("0", "1.6"),
          framing: { aspect: "9:16", rotation: "90" },
        },
      ],
      "竖屏第二段",
    );
    // Only the framed clip gets a transform, and its ranges copy the trim ones.
    expect(framed.transformOperations).toHaveLength(1);
    expect(framed.transformOperations[0]).toMatchObject({
      opId: "transform-seq-2",
      order: "2",
      trackId: "v1",
      clipId: "clip-seq-2",
      crop: { x: "219", y: "0", width: "202", height: "360" },
      scale: { width: "0", height: "0" },
      rotationDegrees: "90",
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: "8", den: "5" } },
      recordRange: { start: { num: "2", den: "1" }, duration: { num: "8", den: "5" } },
    });
    // An untouched clip contributes nothing, so unframed plans keep their hash.
    expect(
      buildSequenceDraft(project, twoClips, "原样画幅").transformOperations,
    ).toEqual([]);
    expect(
      buildSequenceDraft(
        project,
        [{ id: "s1", assetId: "a-25", assetName: "a.mp4", range: readTrimRange("0", "2") }],
        "无字幕",
        { captions: { mode: "metadata" } },
      ).subtitleOperations,
    ).toEqual([]);
  });

  it("records a named undo step per band edit and folds a typed gesture into one", () => {
    const clip = (id: string, duration: string) => ({
      id,
      assetId: "a-25",
      assetName: "a.mp4",
      range: readTrimRange("0", duration),
    });
    const only = clip("s1", "1");
    let history = emptySequenceEditHistory();
    expect(describeSequenceHistory(history)).toEqual({
      canUndo: false,
      canRedo: false,
      undoLabel: "",
      redoLabel: "",
    });

    // Appending a clip is a step named after the edit, not after the clip id.
    history = recordSequenceEdit(history, [], [only], "追加「a.mp4」");
    expect(describeSequenceHistory(history)).toEqual({
      canUndo: true,
      canRedo: false,
      undoLabel: "追加「a.mp4」",
      redoLabel: "",
    });

    // The same clips written with a different key order are not an edit: an
    // accidental `{...clip}` copy must not fill the stack with no-ops.
    const reordered = {
      assetName: "a.mp4",
      range: readTrimRange("0", "1"),
      assetId: "a-25",
      id: "s1",
    };
    expect(sameSequenceClips([only], [reordered])).toBe(true);
    expect(recordSequenceEdit(history, [only], [reordered], "改画幅")).toBe(history);

    // A typed field folds into one step: three keystrokes, one undo, and the
    // snapshot it restores is the value before the gesture started.
    history = recordSequenceEdit(history, [only], [clip("s1", "1.0")], "改第 1 段区间", "range:s1");
    history = recordSequenceEdit(history, [clip("s1", "1.0")], [clip("s1", "1.2")], "改第 1 段区间", "range:s1");
    expect(history.undo).toHaveLength(2);
    expect(history.undo[1]!.label).toBe("改第 1 段区间");
    const back = undoSequenceEdit(history, [clip("s1", "1.2")])!;
    expect(back.label).toBe("改第 1 段区间");
    expect(back.clips[0]!.range.duration).toEqual({ num: "1", den: "1" });
    // Undo leaves a redo step, and a fresh edit drops that branch.
    expect(describeSequenceHistory(back.history)).toMatchObject({
      canUndo: true,
      canRedo: true,
      redoLabel: "改第 1 段区间",
    });
    const restored = redoSequenceEdit(back.history, back.clips)!;
    // `readTrimRange` keeps the typed hundredths, unreduced — that is what redo returns.
    expect(restored.clips[0]!.range.duration).toEqual({ num: "12", den: "10" });
    expect(describeSequenceHistory(restored.history)).toMatchObject({
      canRedo: false,
      redoLabel: "",
    });
    // A real edit drops the redo branch; an edit that changes nothing keeps it
    // (there is nothing to redo over).
    expect(
      recordSequenceEdit(back.history, back.clips, [clip("s1", "2")], "改第 1 段区间").redo,
    ).toEqual([]);
    expect(recordSequenceEdit(back.history, back.clips, back.clips, "改第 1 段区间").redo).toHaveLength(1);
    // Undo past the first step is a no-op, not a crash.
    expect(undoSequenceEdit(emptySequenceEditHistory(), [])).toBeNull();
    expect(redoSequenceEdit(emptySequenceEditHistory(), [])).toBeNull();

    // The stack is bounded: the oldest steps fall off, the newest stay undoable.
    let bounded = emptySequenceEditHistory();
    for (let index = 0; index < SEQUENCE_HISTORY_LIMIT + 8; index += 1) {
      bounded = recordSequenceEdit(
        bounded,
        [clip("s1", String(index + 1))],
        [clip("s1", String(index + 2))],
        `改第 ${index + 1} 次`,
      );
    }
    expect(bounded.undo).toHaveLength(SEQUENCE_HISTORY_LIMIT);
    expect(bounded.undo[bounded.undo.length - 1]!.label).toBe(
      `改第 ${SEQUENCE_HISTORY_LIMIT + 8} 次`,
    );
  });
});

describe("delivery strip rows", () => {
  const base = {
    outputFrame: "source",
    onOutputFrame: () => {},
    outputScaling: "fit",
    onOutputScaling: () => {},
    pixelAspect: "auto",
    onPixelAspect: () => {},
    h264Level: "auto",
    onH264Level: () => {},
    quality: "default",
    onQuality: () => {},
    keyframe: "auto",
    onKeyframe: () => {},
    intraOnly: false,
    onIntraOnly: () => {},
    bitrateCap: "auto",
    onBitrateCap: () => {},
    loudness: "off",
    onLoudness: () => {},
    captionSidecar: "none",
    onCaptionSidecar: () => {},
    audio: true,
    onAudio: () => {},
    audioChannels: "mix",
    onAudioChannels: () => {},
    outputMedia: "video",
    onOutputMedia: () => {},
    deliveryRate: "grid",
    onDeliveryRate: () => {},
    captionCount: 3,
  };

  it("keeps one row per delivery knob, in the band's order, with the same labels", () => {
    const rows = deliveryControls(base);
    expect(rows.map((row) => row.aria)).toEqual([
      "成片尺寸",
      "铺满",
      "交付像素比",
      "H.264 级别",
      "画质",
      "关键帧间隔",
      "全帧内交付",
      "交付码率上限",
      "交付响度",
      "交付字幕文件",
      "交付带声音",
      "交付声道",
      "交付介质",
      "交付速率",
    ]);
    expect(rows.filter((row) => row.kind === "checkbox").map((row) => row.aria)).toEqual([
      "全帧内交付",
      "交付带声音",
    ]);
  });

  it("greys out the knobs the current delivery cannot honour", () => {
    const rows = (state: typeof base) =>
      Object.fromEntries(deliveryControls(state).map((row) => [row.aria, row]));

    // A source-sized delivery has nothing to fill, and an audio-only file has no
    // picture knob to set.
    const sourceSize = rows(base);
    expect(sourceSize["铺满"]!.disabled).toBe(true);
    const audioOnly = rows({ ...base, outputMedia: "audio" });
    expect(audioOnly["交付像素比"]!.disabled).toBe(true);
    expect(audioOnly["H.264 级别"]!.disabled).toBe(true);
    expect(audioOnly["全帧内交付"]!.disabled).toBe(true);
    // ...and its per-choice rules, not just the control.
    const cap = audioOnly["交付码率上限"]!.choices!;
    expect(cap.find((choice) => choice.key === "auto")!.disabled).toBe(false);
    expect(cap.filter((choice) => choice.key !== "auto").every((choice) => choice.disabled)).toBe(true);

    // Muting the delivery greys the loudness ladder except "off", and the sidecar
    // cannot be asked for when the program has no cues at all.
    const silent = rows({ ...base, audio: false });
    expect(silent["交付声道"]!.disabled).toBe(true);
    const loudness = silent["交付响度"]!.choices!;
    expect(loudness.find((choice) => choice.key === "off")!.disabled).toBe(false);
    expect(loudness.filter((choice) => choice.key !== "off").every((c) => c.disabled)).toBe(true);
    expect(rows({ ...base, captionCount: 0 })["交付字幕文件"]!.disabled).toBe(true);

    // An all-intra delivery owns the keyframe grid, so the interval is not offered.
    const intra = rows({ ...base, intraOnly: true })["关键帧间隔"]!.choices!;
    expect(intra.filter((choice) => choice.key !== "auto").every((c) => c.disabled)).toBe(true);
  });

  it("offers exactly the contract's choices for each row", () => {
    const choiceKeys = Object.fromEntries(
      deliveryControls(base)
        .filter((row) => row.choices)
        .map((row) => [row.aria, row.choices!.map((choice) => choice.key)]),
    );
    expect(choiceKeys["成片尺寸"]).toEqual(SEQUENCE_OUTPUT_FRAMES.map((frame) => frame.key));
    expect(choiceKeys["交付介质"]).toEqual(OUTPUT_MEDIA_KINDS);
    expect(choiceKeys["交付声道"]).toEqual(["mix", ...OUTPUT_AUDIO_CHANNELS]);
    expect(choiceKeys["画质"]).toEqual(["default", ...OUTPUT_QUALITIES]);
    expect(choiceKeys["交付速率"]).toEqual(SEQUENCE_DELIVERY_RATES.map((choice) => choice.key));
    expect(choiceKeys["交付字幕文件"]).toEqual(SEQUENCE_CAPTION_SIDECARS.map((c) => c.key));
  });
});
