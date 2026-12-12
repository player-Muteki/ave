import { expect, it } from "vitest";
import type { EditorPrincipal, ModelPolicy, SourceAsset } from "@ave/contracts";
import type { AveStore } from "@ave/sqlite";
import type { FrozenEditingContext } from "../src/editing-planning.js";
import { AveToolBroker } from "../src/tool-broker.js";
import type { DaemonQueries } from "../src/store-queries.js";
import { observationFrameLimit, observationScope } from "../src/planner-observation.js";
import { videoObservationIntent } from "../src/video-observation-intent.js";

const time = (num: number, den = 1) => ({ num: String(num), den: String(den) });
const range = (start: number, duration: number) => ({ start: time(start), duration: time(duration) });
const asset = { assetId: "asset", original: { sha256: "hash" }, streams: [{ streamUid: "v", timeBase: time(1, 100) }] } as SourceAsset;
const overview = { mode: "overview" as const, streamUid: "v" };

it("distinguishes requests for the selected picture from metadata, sound, and unrelated retries", () => {
  for (const prompt of ["这两秒发生了什么？", "你看不到画面吗", "告诉我这段视频讲了什么",
    "请描述当前选区里的画面", "What happened in the selected clip?"]) {
    expect(videoObservationIntent(prompt), prompt).toBe("requested");
  }
  for (const prompt of ["把选区剪成两秒", "这段视频有什么音轨？", "视频是什么格式？",
    "Just trim this to 2 seconds", "视频里的人说了什么？", "如何授权模型看视频？"]) {
    expect(videoObservationIntent(prompt), prompt).toBe("unspecified");
  }
  for (const prompt of ["不用看画面，告诉我帧率", "只根据元数据回答这段视频发生了什么",
    "别把预览帧发给模型", "Please use metadata only. What happened here?"]) {
    expect(videoObservationIntent(prompt), prompt).toBe("forbidden");
  }
  expect(videoObservationIntent("再看一下", [{ prompt: "你看不到画面吗" }])).toBe("requested");
  expect(videoObservationIntent("再看一下", [{ prompt: "查询视频元数据" }])).toBe("unspecified");
});

it("maps the frozen, reversed and retimed program interval, intersecting both run selections", () => {
  const clip = { clipId: "clip", source: { assetId: "asset", assetContentHash: "hash", streamUid: "v" },
    trackId: "v1", sourceRange: range(20, 8), recordRange: range(0, 4), speed: time(2), reverse: true };
  const editing = { scope: { clipIds: ["clip"], range: range(1, 1) }, document: {
    draft: { trimOperations: [clip], transitionOperations: [] },
  } } as unknown as FrozenEditingContext;
  expect(observationScope(asset, overview, undefined, editing)).toEqual(range(24, 2));
  const selected = { assetId: "asset", expectedRevision: "1", sourceRange: range(25, 3) };
  expect(observationScope(asset, overview, selected, editing)).toEqual(range(25, 1));
  expect(() => observationScope(asset, { ...overview, sourceRange: range(24, 2) }, selected, editing))
    .toThrow(/授权选区/);
  expect(() => observationScope(asset, { ...overview, streamUid: "other" }, selected, editing)).toThrow();
  expect(() => observationScope(asset, overview, { ...selected, assetId: "other" }, editing)).toThrow();
});

it("keeps gaps between selected source intervals private", () => {
  const clips = [1, 4].map((start, index) => ({ clipId: "clip-" + index, trackId: "v1",
    source: { assetId: "asset", assetContentHash: "hash", streamUid: "v" },
    sourceRange: range(start, 1), recordRange: range(index, 1) }));
  const editing = { scope: { clipIds: clips.map(c => c.clipId) }, document: {
    draft: { trimOperations: clips, transitionOperations: [] },
  } } as unknown as FrozenEditingContext;
  expect(() => observationScope(asset, overview, undefined, editing)).toThrow(/不连续/);
  expect(() => observationScope(asset, { ...overview, sourceRange: range(1, 4) }, undefined, editing)).toThrow();
  expect(observationScope(asset, { ...overview, sourceRange: range(4, 1) }, undefined, editing)).toEqual(range(4, 1));
});

it("binds remote previews to an enabled project, model and exact HTTPS destination", () => {
  const principal: EditorPrincipal = { principalId: "owner", role: "owner", projectIds: null };
  const model = { provider: "compatible", id: "vision" };
  const policy: ModelPolicy = { provider: model.provider, modelId: model.id, location: "cloud", stages: ["planning"], enabled: true };
  let cloudAllowed = true;
  const store = { devices: { authorizeProject() {} },
    projects: { cloudModelsAllowed: () => cloudAllowed },
    plans: { listModelPolicies: () => [policy], modelAllowed: () => policy.enabled }
  } as unknown as AveStore;
  const check = (url: string) => observationFrameLimit(store, "p", principal, model, url);
  const destination = "https://vision.test";
  expect(() => check(destination)).toThrow();
  policy.framePreviewDestination = destination;
  policy.maxFrames = "3";
  expect(check(destination + "/v1")).toBe(3);
  expect(() => check("https://vision.test.other")).toThrow();
  expect(() => check("http://vision.test")).toThrow();
  expect(() => observationFrameLimit(store, "p", principal, undefined, destination)).toThrow();
  cloudAllowed = false;
  expect(() => check(destination)).toThrow();
  expect(observationFrameLimit(store, "p", principal, undefined, "http://127.0.0.1:8000/v1")).toBe(8);
  cloudAllowed = true;
  policy.enabled = false;
  expect(() => check(destination)).toThrow();
});

it("invalidates decoded and in-flight sheets when a steering instruction changes the selection", async () => {
  const contentHash = "a".repeat(64);
  const store = { projects: { getProjectSnapshot: () => ({
    assets: [{ ...asset, original: { sha256: contentHash } }],
  }) } } as unknown as AveStore;
  const frame = { manifest: { frames: [1] }, image: Buffer.from("pixels") };
  let finish: () => void;
  const inFlight = new Promise<void>(resolve => { finish = resolve; });
  let decoding = false;
  const broker = new AveToolBroker(store, {} as DaemonQueries, {
    projectId: "p", runId: "r", principal: { principalId: "owner", role: "owner", projectIds: null },
    checkObservationGrant: () => 8,
    observe: async () => { if (decoding) await inFlight; return frame; },
  });
  const read = (toolCallId: string) => broker.invoke({ protocolVersion: "1", toolCallId,
    tool: "get_contact_sheet", args: { assetId: asset.assetId, contentHash, observation: overview } });
  await read("ready");
  decoding = true;
  const pending = read("pending");
  broker.updateEditing({ scope: { clipIds: ["other"] } } as FrozenEditingContext);
  finish!();
  await expect(pending).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  expect(() => broker.consumeObservations(["ready"])).toThrow();
  expect(() => broker.consumeObservations(["pending"])).toThrow();
  await read("current");
  expect(() => broker.consumeObservations(["current"])).not.toThrow();
});
