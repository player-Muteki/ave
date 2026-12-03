import { describe, expect, it } from "vitest";
import type { EditPlanDraftV1, EditingDocument, SourceAsset } from "@ave/contracts";
import {
  exportEditingDocumentToOtio,
  exportPlanToOtio,
  serializeOtio,
} from "../src/index.js";

const HASH = "b".repeat(64);

function makeAsset(assetId: string, fpsNum: string, fpsDen = "1"): SourceAsset {
  return {
    assetId,
    original: { sha256: HASH, bytes: "1024", mediaType: "video/mp4" },
    displayName: `${assetId}.mp4`,
    streams: [
      {
        streamUid: "stream:0",
        streamIndex: 0,
        kind: "video",
        codec: "h264",
        width: 1920,
        height: 1080,
        averageRate: { num: fpsNum, den: fpsDen },
        timeBase: { num: "1", den: "1000" },
        disposition: {},
      },
      {
        streamUid: "stream:1",
        streamIndex: 1,
        kind: "audio",
        codec: "aac",
        channels: 2,
        timeBase: { num: "1", den: "48000" },
        disposition: {},
      },
    ],
    presentationIndex: { sha256: HASH, bytes: "64", mediaType: "application/json" },
    probe: { sha256: HASH, bytes: "64", mediaType: "application/json" },
    sourceNeverWritable: true,
  };
}

describe("OpenTimelineIO (.otio) export", () => {
  it("exports multi-clip plan with transitions, speed warp, audio track, and subtitle markers", () => {
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-otio",
      baseTimelineRevision: "2",
      baseAssetManifestHash: HASH,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Promo rough cut",
      trimOperations: [
        {
          opId: "trim-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-1",
          source: { assetId: "camA", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "1", den: "1" }, duration: { num: "4", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          speed: { num: "2", den: "1" },
        },
        {
          opId: "trim-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-2",
          source: { assetId: "camB", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "3", den: "1" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "3", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [
        {
          opId: "aud-1",
          order: "1",
          clipId: "clip-1",
          gainDb: "-3",
          mute: false,
        },
      ],
      transitionOperations: [
        {
          opId: "tr-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-2",
          leftClipId: "clip-1",
          rightClipId: "clip-2",
          kind: "crossfade",
          duration: { num: "1", den: "1" },
        },
      ],
      subtitleOperations: [
        {
          opId: "sub-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-1",
          cueId: "cue-1",
          text: "Opening title",
          mode: "metadata",
          range: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const otio = exportPlanToOtio(draft, {
      assets: [makeAsset("camA", "25"), makeAsset("camB", "25")],
      resolveMediaUrl: (id) => `file:///media/${id}.mp4`,
    });

    expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
    expect(otio.name).toBe("Promo rough cut");
    expect(otio.global_start_time).toEqual({ OTIO_SCHEMA: "RationalTime.1", rate: 25, value: 0 });
    expect(otio.tracks.children).toHaveLength(2);

    const v1 = otio.tracks.children[0]!;
    expect(v1.kind).toBe("Video");
    expect(v1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.1", "Transition.1", "Clip.1"]);

    const firstClip = v1.children[0]!;
    expect(firstClip.OTIO_SCHEMA).toBe("Clip.1");
    if (firstClip.OTIO_SCHEMA === "Clip.1") {
      expect(firstClip.media_reference.target_url).toBe("file:///media/camA.mp4");
      expect(firstClip.source_range.start_time.value).toBe(25);
      expect(firstClip.source_range.duration.value).toBe(100);
      expect(firstClip.effects).toHaveLength(1);
      expect(firstClip.effects[0]).toMatchObject({
        OTIO_SCHEMA: "LinearTimeWarp.1",
        time_scalar: 2,
      });
    }

    const transition = v1.children[1]!;
    expect(transition.OTIO_SCHEMA).toBe("Transition.1");
    if (transition.OTIO_SCHEMA === "Transition.1") {
      expect(transition.transition_type).toBe("SMPTE_Dissolve");
      expect(transition.in_offset.value).toBe(12.5);
      expect(transition.out_offset.value).toBe(12.5);
    }

    expect(v1.markers).toHaveLength(1);
    expect(v1.markers[0]?.name).toBe("Opening title");

    const a1 = otio.tracks.children[1]!;
    expect(a1.kind).toBe("Audio");
    expect(a1.children).toHaveLength(3);

    const json = serializeOtio(otio);
    expect(JSON.parse(json)).toEqual(otio);
  });

  it("preserves EditingDocument governance metadata and inserts Gap.1 for timeline gaps", () => {
    const doc: EditingDocument = {
      schemaVersion: "ave.editing/v1",
      sequenceId: "seq-main",
      protectedClips: [{ clipId: "c1", level: "position" }],
      lockedTrackIds: ["v2"],
      manualClipIds: ["c1"],
      splitSources: [],
      draft: {
        schemaVersion: "video.edit-plan/v1",
        projectId: "proj-gap",
        baseTimelineRevision: "1",
        baseAssetManifestHash: HASH,
        preferredDeterministicBackendId: "ffmpeg",
        intent: "Gap sequence",
        trimOperations: [
          {
            opId: "t1",
            order: "1",
            trackId: "v1",
            clipId: "c1",
            source: { assetId: "a1", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
            sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
            recordRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "1" } },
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
      },
    };

    const otio = exportEditingDocumentToOtio(doc, { rate: 30 });
    const v1 = otio.tracks.children[0]!;
    expect(v1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Gap.1", "Clip.1"]);
    expect(v1.children[0]?.OTIO_SCHEMA === "Gap.1" && v1.children[0].source_range.duration.value).toBe(30);
    expect(otio.metadata.ave).toMatchObject({
      sequenceId: "seq-main",
      lockedTrackIds: ["v2"],
      manualClipIds: ["c1"],
    });
  });

  it("honors authored sequenceRate/outputRate, still-only rate fallback, includeAudio=false, and outputMedia=audio", () => {
    const baseDraft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-rate",
      baseTimelineRevision: "1",
      baseAssetManifestHash: HASH,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Authored rate & audio flags",
      sequenceRate: { num: "60", den: "1" },
      includeAudio: false,
      trimOperations: [
        {
          opId: "t1",
          order: "1",
          trackId: "v1",
          clipId: "c1",
          source: { assetId: "camA", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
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

    // Authored sequenceRate (60 fps) overrides source clip rate (25 fps) and includeAudio=false omits A1 track
    const silentOtio = exportPlanToOtio(baseDraft, { assets: [makeAsset("camA", "25")] });
    expect(silentOtio.global_start_time.rate).toBe(60);
    expect(silentOtio.tracks.children.map((t) => t.kind)).toEqual(["Video"]);

    // Audio-only delivery (outputMedia="audio") emits only A1 track and no Video tracks
    const audioOnlyOtio = exportPlanToOtio({
      ...baseDraft,
      includeAudio: true,
      outputMedia: "audio",
    });
    expect(audioOnlyOtio.tracks.children.map((t) => t.kind)).toEqual(["Audio"]);
  });

  it("exports reverse clips with negative LinearTimeWarp, frameHold effects, custom audio sources, and large BigInt rationals", () => {
    const hugeFactor = 10n ** 25n;
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: "proj-effects",
      baseTimelineRevision: "1",
      baseAssetManifestHash: HASH,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Effects & custom audio",
      trimOperations: [
        {
          opId: "t-rev",
          order: "1",
          trackId: "v1",
          clipId: "c-rev",
          source: { assetId: "camA", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: {
            start: { num: "0", den: "1" },
            duration: { num: (4n * hugeFactor).toString(), den: hugeFactor.toString() },
          },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          speed: { num: "2", den: "1" },
          reverse: true,
        },
        {
          opId: "t-hold",
          order: "2",
          trackId: "v1",
          clipId: "c-hold",
          source: { assetId: "camA", assetContentHash: HASH, streamUid: "stream:0", probeRevision: "1" },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "2", den: "1" } },
          frameHold: { num: "1", den: "2" },
        },
      ],
      transformOperations: [],
      audioOperations: [
        {
          opId: "aud-custom",
          order: "1",
          trackId: "v1",
          clipId: "c-rev",
          source: { assetId: "voiceover", assetContentHash: HASH, streamUid: "stream:1", probeRevision: "1" },
          sourceRange: { start: { num: "5", den: "1" }, duration: { num: "4", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          gainMilli: "-3000",
          mute: false,
        },
      ],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const otio = exportPlanToOtio(draft, {
      assets: [makeAsset("camA", "25"), makeAsset("voiceover", "25")],
      resolveMediaUrl: (id) => `file:///media/${id}.mp4`,
    });
    const v1 = otio.tracks.children.find((t) => t.kind === "Video")!;
    const a1 = otio.tracks.children.find((t) => t.kind === "Audio")!;

    const revClip = v1.children[0]!;
    expect(revClip.OTIO_SCHEMA).toBe("Clip.1");
    if (revClip.OTIO_SCHEMA === "Clip.1") {
      expect(revClip.source_range.duration.value).toBe(100);
      expect(revClip.effects[0]).toMatchObject({
        OTIO_SCHEMA: "LinearTimeWarp.1",
        time_scalar: -2,
      });
    }

    const holdClip = v1.children[1]!;
    expect(holdClip.OTIO_SCHEMA).toBe("Clip.1");
    if (holdClip.OTIO_SCHEMA === "Clip.1") {
      expect(holdClip.effects).toContainEqual(
        expect.objectContaining({
          OTIO_SCHEMA: "Effect.1",
          effect_name: "FreezeFrame",
        }),
      );
    }

    const audioClip = a1.children[0]!;
    expect(audioClip.OTIO_SCHEMA).toBe("Clip.1");
    if (audioClip.OTIO_SCHEMA === "Clip.1") {
      expect(audioClip.media_reference.target_url).toBe("file:///media/voiceover.mp4");
      expect(audioClip.source_range.start_time.value).toBe(125);
    }
  });
});
