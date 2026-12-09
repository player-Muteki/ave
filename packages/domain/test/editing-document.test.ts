import { describe, expect, it } from "vitest";
import { editingProgramRanges, type AcceptedEditPlan, type EditPlanDraftV1, type EditingScope } from "@ave/contracts";
import { applyEditingPatches, assertEditingCandidate, editingToPlan, planToEditingDocument } from "../src/index.js";

const time = (num: number, den = 1) => ({ num: String(num), den: String(den) });
const range = (start: number, duration: number) => ({ start: time(start), duration: time(duration) });
const hash = "a".repeat(64);
const all: EditingScope = { clipIds: [] };
function source(index: number, audio = false) {
  return { assetId: "asset" + index, assetContentHash: hash, streamUid: audio ? "audio" : "video", probeRevision: "1" };
}
function plan(): EditPlanDraftV1 {
  const trimOperations = [1, 2, 3].map((index) => ({
    opId: "trim" + index, trackId: "v1", clipId: "c" + index, source: source(index), sourceRange: range(1, 4),
    recordRange: range((index - 1) * 4, 4), order: String(index),
  }));
  return {
    schemaVersion: "video.edit-plan/v1", projectId: "p", baseTimelineRevision: "5", baseAssetManifestHash: hash,
    intent: "三个镜头", sequenceRate: time(25), outputFrame: {width: 640, height: 360}, trimOperations,
    audioOperations: [{...structuredClone(trimOperations[1]), opId: "gain2", source: source(2, true), mute: false, gainMilli: "-1800"}],
    transitionOperations: [], transformOperations: [], subtitleOperations: [{
      trackId: "s1", opId: "sub-op", cueId: "sub", clipId: "c2", text: "原字幕", range: range(5, 1),
      order: "1", mode: "burn-in", style: { anchor: "top", size: "large", color: "yellow", background: "box" },
    }], generationRequests: [], qaRequirements: [], externalDestinations: [], maxCostMicros: "0",
  };
}
const make = () => planToEditingDocument(plan(), "main");
const anchored = (position: boolean = false) => applyEditingPatches(make(), [
  { kind: "protect", clipId: "c2", mode: position ? "position" : "content" },
]);

describe("共享剪辑文档", () => {
  it("可完整还原已接受方案的源映射、时间、字幕样式、音量与输出参数，重绑不修改原件", () => {
    const draft = plan();
    const accepted: AcceptedEditPlan = { ...draft, deterministicBackendId: "ffmpeg", planId: "plan", runId: "run",
      revision: "2", idempotencyKey: "request", planHash: hash, status: "proposed" };
    const document = planToEditingDocument(accepted, "main");
    expect(editingToPlan(document)).toEqual(draft);
    expect(editingToPlan(document, { revision: "10", manifestHash: "b".repeat(64) }).baseTimelineRevision).toBe("10");
    expect(document.draft.baseTimelineRevision).toBe("5");
    expect(() => planToEditingDocument(Object.assign(structuredClone(accepted), { pluginEffects: ["unknown"] }), "main")).toThrow();
    expect(() => planToEditingDocument({...draft, externalDestinations:["file"]}, "main")).toThrow();
  });

  it("记录镜头谱系、独立音频与字幕身份，裁剪和排序使用精确时钟", () => {
    const base = make();
    const result = applyEditingPatches(base, [
      {kind:"split", clipId:"c2", at:time(5), newClipId:"right"},
      {kind:"move", clipId:"right", beforeClipId:"c1"},
      {kind:"trim", clipId:"right", sourceRange:range(3,2)},
      {kind:"audio", clipId:"right", source:source(2,true), gainMilli:"-3000", mute:true},
    ]);
    expect(result.draft.trimOperations.map(op => op.clipId)).toEqual(["right","c1","c2","c3"]);
    expect(result.splitSources).toEqual([{clipId:"right",parentClipId:"c2"}]);
    expect(result.draft.subtitleOperations[0]).toMatchObject({clipId:"right",cueId:"sub",range:range(0,1),style:{color:"yellow"}});
    expect(result.draft.audioOperations.find(op=>op.clipId === "right")).toMatchObject({sourceRange:range(3,2), recordRange:range(0,2),gainMilli:"-3000",mute:true});
    expect(result.draft.audioOperations[0]).toMatchObject({clipId:"c2",gainMilli:"-1800",mute:false});
    expect(editingToPlan(result).trimOperations[3].opId).toBe("trim3");
    expect(base).toEqual(make());
  });

  it("转场重叠从节目时钟扣除，相关字幕随镜头移动", () => {
    const doc = applyEditingPatches(make(), [
      {kind:"transition",leftClipId:"c1",rightClipId:"c2",look:"crossfade",duration:time(4,25)},
      {kind:"transition",leftClipId:"c2",rightClipId:"c3",look:"wipe",duration:time(6,25)},
    ]);
    expect(editingProgramRanges(doc).get("c2")?.start).toEqual(time(96,25));
    expect(editingProgramRanges(doc).get("c3")?.start).toEqual(time(38,5));
    expect(doc.draft.subtitleOperations[0].range.start).toEqual(time(121,25));
    expect(doc.draft.trimOperations[2].recordRange.start).toEqual(time(8));
  });

  it("拒绝局部修改引起的范围外移动，整片修改可移动内容保护镜头并重定位字幕", () => {
    const base = anchored();
    const moved = applyEditingPatches(base, [{kind:"trim",clipId:"c1",sourceRange:range(1,3)}]);
    const candidate = planToEditingDocument(moved.draft, "main", base);
    expect(() => assertEditingCandidate(base, candidate, {clipIds:["c1"]})).toThrow(/选区外/);
    expect(assertEditingCandidate(base, candidate, all).find(d=>d.clipId === "c2")).toMatchObject({kind:"moved"});
    expect(() => applyEditingPatches(anchored(true), [{kind:"trim",clipId:"c1",sourceRange:range(1,3)}])).toThrow(/保护/);
    candidate.draft.subtitleOperations[0].range.start = time(5);
    expect(() => assertEditingCandidate(base, candidate, all)).toThrow(/保护/);
  });

  it("结构化差异检查关联音轨、字幕样式、轨道混音、送出范围和跨轨覆盖", () => {
    const base = anchored();
    for (const alter of [
      (p: EditPlanDraftV1) => { p.audioOperations[0].mute = true; },
      (p: EditPlanDraftV1) => { p.subtitleOperations[0].style!.background = "none"; },
      (p: EditPlanDraftV1) => { p.subtitleOperations[0].clipId = "c3"; },
      (p: EditPlanDraftV1) => { p.audioTrackOperations = [{opId:"mix",order:"1",trackId:"v1",gainMilli:"-1200",mute:false}]; },
      (p: EditPlanDraftV1) => { p.outputRange = range(0,1); },
      (p: EditPlanDraftV1) => { p.trimOperations.push({...structuredClone(p.trimOperations[0]),trackId:"v2",clipId:"overlay",recordRange:range(4,4)}); },
      (p: EditPlanDraftV1) => { p.subtitleOperations.push({...p.subtitleOperations[0],cueId:"elsewhere",clipId:"c3",range:range(4,1)}); },
    ]) {
      const altered = editingToPlan(base);
      alter(altered);
      expect(() => assertEditingCandidate(base,planToEditingDocument(altered,"main",base),all)).toThrow(/保护/);
    }
  });

  it("选定片段禁止伪造字幕归属以改动外部节目时间，允许只在指定区间内改字", () => {
    const base = make();
    const altered = editingToPlan(base);
    altered.subtitleOperations[0].text = "修改";
    const after = planToEditingDocument(altered,"main",base);
    const [change] = assertEditingCandidate(base,after,{clipIds:["c2"],range:range(5,1)});
    expect(change.fields).toEqual(["字幕"]);
    expect(change.description).toContain("「原字幕」 5s–6s → 「修改」 5s–6s");
    after.draft.subtitleOperations[0].range.start = time(1);
    expect(() => assertEditingCandidate(base,after,{clipIds:["c2"]})).toThrow(/选区外/);
    const locked = applyEditingPatches(base,[{kind:"lockTrack",trackId:"s1",locked:true}]);
    expect(() => assertEditingCandidate(locked,planToEditingDocument(altered,"main",locked),all)).toThrow(/已锁轨道/);
  });
});

it("maps a partial picture effect through a transition and protects an old effect outside the selection", () => {
  const base = applyEditingPatches(make(), [
    { kind: "transition", leftClipId: "c1", rightClipId: "c2", look: "crossfade", duration: time(1) },
  ]);
  const draft = structuredClone(base.draft);
  const second = draft.trimOperations[1]!;
  second.pixelProgram = { red: "g", green: "b", blue: "r", activeRange: range(5, 1) };
  const candidate = planToEditingDocument(draft, "main", base);
  const scope = { clipIds: ["c2"], range: range(4, 1) };
  expect(assertEditingCandidate(base, candidate, scope)).toMatchObject([
    { fields: ["画面效果"], range: scope.range },
  ]);
  expect(() => assertEditingCandidate(base, candidate, { ...scope, range: range(5, 1) })).toThrow(/选区外/);
  const priorDraft = structuredClone(draft);
  priorDraft.trimOperations[1]!.pixelProgram!.activeRange = range(4, 1);
  const prior = planToEditingDocument(priorDraft, "main", base);
  expect(() => assertEditingCandidate(prior, candidate, scope)).toThrow(/选区外/);
  const locked = applyEditingPatches(base, [{ kind: "protect", clipId: "c2", mode: "content" }]);
  expect(() => assertEditingCandidate(locked, planToEditingDocument(draft, "main", locked), scope)).toThrow(/保护/);
});

it("checks split children against the selected track and programme footprint",()=>{
  const before = make();
  const split = applyEditingPatches(before,[{kind:"split",clipId:"c1",at:time(2),newClipId:"right"}]);
  const proposal = planToEditingDocument(split.draft,before.sequenceId,before);
  expect(proposal.splitSources).toEqual([{clipId:"right",parentClipId:"c1"}]);
  expect(assertEditingCandidate(before,proposal,{clipIds:["c1"]}).find(change=>change.clipId==="right")?.kind).toBe("added");
  expect(()=>assertEditingCandidate(before,proposal,{clipIds:["c2"]})).toThrow(/选区外/);
  const overlay=editingToPlan(before);
  overlay.trimOperations.push({...overlay.trimOperations[0]!,clipId:"overlay",trackId:"v2",sourceRange:range(0,1),recordRange:range(0,1)});
  expect(()=>assertEditingCandidate(before,planToEditingDocument(overlay,"main",before),{clipIds:["c1"]})).toThrow(/选区外/);
  const locked = applyEditingPatches(before,[{kind:"lockTrack",trackId:"v1",locked:true}]);
  expect(()=>assertEditingCandidate(locked,planToEditingDocument(overlay,"main",locked),all)).toThrow(/保护|锁/);
});

it("clamps fades on split/trim and prunes non-adjacent transitions when inserting or moving clips", () => {
  const base = make();
  base.draft.trimOperations[0]!.fadeIn = time(3);
  base.draft.trimOperations[0]!.fadeOut = time(1);
  base.draft.audioOperations[0]!.fadeIn = time(3);
  base.draft.audioOperations[0]!.fadeOut = time(1);

  // Split 4s clip c1 at 2s: fadeIn (3s) on left half must be clamped to 2s so assertEditablePlan succeeds
  const afterSplit = applyEditingPatches(base, [
    { kind: "split", clipId: "c1", at: time(2), newClipId: "c1-right" },
  ]);
  const leftClip = afterSplit.draft.trimOperations.find((c) => c.clipId === "c1")!;
  expect(leftClip.fadeIn).toEqual(time(2));

  // Add a transition between c1 and c1-right, then insert a new clip before c1-right:
  // the transition between c1 and c1-right is no longer adjacent and must be cleanly pruned.
  const withTr = applyEditingPatches(afterSplit, [
    {
      kind: "transition",
      leftClipId: "c1",
      rightClipId: "c1-right",
      look: "crossfade",
      duration: time(1, 2),
    },
  ]);
  expect(withTr.draft.transitionOperations).toHaveLength(1);

  const afterInsertBetween = applyEditingPatches(withTr, [
    {
      kind: "insert",
      clipId: "c-mid",
      beforeClipId: "c1-right",
      source: leftClip.source,
      sourceRange: range(0, 1),
    },
  ]);
  expect(afterInsertBetween.draft.transitionOperations).toHaveLength(0);
});
