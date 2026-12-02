import { execFile } from "node:child_process";
import { readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { downloadArtifactBytes, sha256HexBrowserSafe } from "@ave/client-sdk";
import { type EditPlanDraftV1, type JobSnapshot } from "@ave/contracts";
import { freezeEditingContext, submitEditingProposal } from "../../src/editing-planning.js";
import { createHarness, decodeCheck, importMedia, probeFrames, meanLuma } from "./harness.js";

const exec = promisify(execFile);
const harness = createHarness();
afterEach(() => harness.cleanup());
const seconds = (num: number, den = 1) => ({
  num: String(num),
  den: String(den),
});
const range = (start: number, duration: number, den = 1) => ({
  start: seconds(start, den),
  duration: seconds(duration, den),
});

async function decoded(file: string, stream: "video" | "audio", start: number, length: number) {
  const output =
    stream === "video"
      ? ["-an", "-pix_fmt", "gray", "-f", "rawvideo"]
      : ["-vn", "-ac", "1", "-ar", "12000", "-f", "s16le"];
  return (
    await exec(
      "ffmpeg",
      ["-v", "error", "-i", file, "-ss", String(start), "-t", String(length), ...output, "pipe:1"],
      { encoding: "buffer", maxBuffer: 8_000_000 },
    )
  ).stdout;
}

it("renders the same cross-cut picture, subtitle and sound in a version-bound range and in the approved export", async () => {
  const { mediaDir, client } = await harness.openWorkbench("ave-shared-editing-");
  const daemon = harness.daemons.at(-1)!;
  const principal = daemon.ownerPrincipal();
  const project = await client.createProject({
    requestId: "project",
    title: "三镜头",
    automaticExecution: true,
  });
  const { projectId } = project;
  const conversationId = project.conversations![0]!.conversationId;
  const assets = [];
  for (const [i, color] of ["red", "green", "blue"].entries()) {
    const file = path.join(mediaDir, `clip-${i}.mp4`);
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=256x144:r=25`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${330 * (i + 1)}:sample_rate=48000`,
      ...(i === 2 ? ["-vf", "drawbox=color=white:t=fill:enable='lt(t,0.12)'"] : []),
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-pix_fmt",
      "yuv420p",
      file,
    ]);
    assets.push(await importMedia(client, projectId, file, `source-${i}`));
  }
  const snapshot = await client.getProject(projectId);
  const clips = assets.map((asset, index) => ({
    opId: `shot-${index}`,
    order: String(index + 1),
    trackId: "v1",
    clipId: `clip-${index}`,
    source: {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      probeRevision: "1",
      streamUid: asset.streams.find((s) => s.kind === "video")!.streamUid,
    },
    sourceRange: range(0, 1),
    recordRange: range(index, 1),
  }));
  const draft: EditPlanDraftV1 = {
    schemaVersion: "video.edit-plan/v1",
    projectId,
    intent: "三段初稿",
    baseTimelineRevision: snapshot.revision,
    baseAssetManifestHash: snapshot.baseAssetManifestHash,
    trimOperations: clips,
    transformOperations: [],
    audioOperations: [],
    transitionOperations: [
      {
        opId: "cross",
        order: "1",
        trackId: "v1",
        clipId: "clip-1",
        leftClipId: "clip-0",
        rightClipId: "clip-1",
        kind: "crossfade",
        duration: seconds(2, 5),
      },
    ],
    subtitleOperations: [
      {
        opId: "caption",
        order: "1",
        trackId: "s1",
        clipId: "clip-1",
        cueId: "line",
        text: "FIRST",
        mode: "metadata",
        range: range(17, 7, 25),
      },
    ],
    generationRequests: [],
    externalDestinations: [],
    qaRequirements: [],
    maxCostMicros: "0",
  };
  const submit = (
    run: string,
    proposed: EditPlanDraftV1,
    baseVersion: number,
    ids: string[],
    wake = true,
  ) => {
    const frozen = freezeEditingContext(
      daemon.store,
      {
        requestId: "request-" + run,
        projectId,
        conversationId,
        prompt: "编辑",
        editing: { baseVersion, scope: { clipIds: ids } },
      },
      principal,
    )!;
    const send = () => submitEditingProposal(daemon.store, proposed, run, "tool", principal, frozen);
    const result = send();
    expect(send()).toEqual(result);
    if (wake) daemon.workspaces.wake();
    return result;
  };
  const first = submit("initial", draft, 0, []);
  async function output(planId: string, kind: "preview" | "export", target: string) {
    let job: JobSnapshot | undefined;
    await expect
      .poll(
        async () => {
          const { jobs } = await client.getProject(projectId);
          job = jobs.find((item) => item.planId === planId && item.kind === kind);
          const failure = jobs.find((item) => item.planId === planId && (item.error || item.saveError));
          if (failure) throw new Error(JSON.stringify(failure.error ?? failure.saveError));
          return kind === "export" ? Boolean(job?.savedFile) : job?.state === "awaiting_review";
        },
        { timeout: 20000, interval: 75 },
      )
      .toBe(true);
    if (kind === "export") return path.join(project.workspace!.directory!, job!.savedFile!.relativePath);
    const artifact = job!.artifacts.find((a) => a.kind === "candidate")!;
    const bytes = await downloadArtifactBytes(
      client,
      { projectId, assetId: artifact.artifactId, revision: artifact.revision },
      sha256HexBrowserSafe,
    );
    await writeFile(target, bytes.bytes);
    return target;
  }
  try {
    const initialFile = await output(first.planId, "preview", path.join(mediaDir, "initial.mp4"));
    const changed = await client.changeEditingSequence({
      projectId,
      conversationId,
      action: "edit",
      baseVersion: 1,
      requestId: "gesture",
      changes: [
        { kind: "trim", clipId: "clip-1", sourceRange: range(1, 4, 5) },
        {
          kind: "subtitle",
          clipId: "clip-1",
          cueId: "line",
          text: "MANUAL",
          range: range(17, 7, 25),
        },
        {
          kind: "audio",
          clipId: "clip-1",
          source: {
            ...clips[1]!.source,
            streamUid: assets[1]!.streams.find((s) => s.kind === "audio")!.streamUid,
          },
          gainMilli: "-6000",
          mute: false,
        },
        { kind: "protect", clipId: "clip-1", mode: "position" },
      ],
    });
    const revised = structuredClone(changed.current!.document.draft);
    revised.trimOperations[2]!.sourceRange.start = seconds(1, 5);
    const forbidden = structuredClone(revised);
    forbidden.subtitleOperations[0]!.text = "ERASED";
    expect(() => submit("out-of-scope", forbidden, 2, ["clip-2"])).toThrow();
    const manualRender = await client.renderEditingVersion({
      projectId,
      requestId: "manual-preview",
      version: 2,
      purpose: "preview",
    });
    await output(manualRender.planId, "preview", path.join(mediaDir, "manual.mp4"));
    await daemon.workspaces.stop();
    const proposal = submit("candidate", revised, 2, ["clip-2"], false);
    const isolated = await client.getEditingState({
      projectId,
      conversationId,
    });
    const candidate = isolated.candidates.find((c) => c.planId === proposal.planId)!;
    expect(isolated.current?.version).toBe(2);
    expect(candidate.differences.map((d) => d.clipId)).toEqual(["clip-2"]);
    expect((await client.getProject(projectId)).jobs.some((j) => j.planId === proposal.planId)).toBe(false);
    expect((await client.getProject(projectId)).jobs.some((job) => job.kind === "export")).toBe(false);
    await client.changeEditingSequence({
      action: "apply",
      projectId,
      requestId: "apply",
      baseVersion: 2,
      candidateId: candidate.candidateId,
      conversationId,
    });
    const full = await client.renderEditingVersion({
      projectId,
      requestId: "full",
      version: 3,
      purpose: "preview",
    });
    expect(full).toMatchObject({
      version: 3,
      planId: proposal.planId,
      projectedFrom: { version: 2, candidateId: candidate.candidateId },
    });
    expect(full.candidateId).toBeUndefined();
    daemon.workspaces.start();
    const fullFile = await output(full.planId, "preview", path.join(mediaDir, "full.mp4"));
    const rpc = {
      projectId,
      requestId: "range",
      version: 3,
      purpose: "preview" as const,
      range: range(10, 20, 25),
    };
    const coldStart = performance.now();
    const partial = await client.renderEditingVersion(rpc);
    const partialFile = await output(partial.planId, "preview", path.join(mediaDir, "range.mp4"));
    const coldMs = Math.round(performance.now() - coldStart);
    const warmStart = performance.now();
    const cache = await client.renderEditingVersion({
      ...rpc,
      requestId: "range-again",
    });
    expect(cache.planId).toBe(partial.planId);
    expect((await client.renderEditingVersion(rpc)).planId).toBe(partial.planId);
    console.info(
      `共享工程局部预览，三段 256×144 / 25 fps，选区 0.8 秒，冷启动 ${coldMs} ms，缓存命中 ${Math.round(performance.now() - warmStart)} ms`,
    );
    expect((await probeFrames(partialFile)).streams[0]?.nb_read_frames).toBe("20");
    const captions = async (file: string) =>
      (await exec("ffmpeg", ["-v", "error", "-i", file, "-map", "0:s:0", "-f", "srt", "pipe:1"])).stdout;
    expect(await captions(fullFile)).toContain("00:00:00,680 --> 00:00:00,960");
    expect(await captions(partialFile)).toMatch(/00:00:00,280 --> 00:00:00,560\s+MANUAL/);
    const frames = await decoded(partialFile, "video", 0, 0.8);
    const reference = await decoded(fullFile, "video", 0.4, 0.8);
    expect(frames.length).toBe(reference.length);
    for (let frame = 0; frame < 20; frame++) {
      let delta = 0;
      for (let i = frame * 256 * 144; i < (frame + 1) * 256 * 144; i++)
        delta += Math.abs(frames[i]! - reference[i]!);
      expect(delta / (256 * 144)).toBeLessThan(4);
    }
    // Compare the waveform as well as duration. Both independently encoded AAC streams retain the transition and gain envelope.
    const pcm = await decoded(partialFile, "audio", 0, 0.8),
      refPcm = await decoded(fullFile, "audio", 0.4, 0.8);
    expect(Math.abs(pcm.length - refPcm.length)).toBeLessThan(64);
    let diffEnergy = 0,
      energy = 0;
    for (let i = 480; i + 480 < Math.min(pcm.length, refPcm.length); i += 2) {
      const a = pcm.readInt16LE(i),
        b = refPcm.readInt16LE(i);
      diffEnergy += (a - b) ** 2;
      energy += b * b;
    }
    expect(diffEnergy / energy).toBeLessThan(0.1);
    const retryInput = { ...rpc, range: range(4, 12, 25), requestId: "retryable-preview" };
    const source = daemon.cas.pathFor(assets[0]!.original);
    await rename(source, source + ".unavailable");
    let failedPlan: string;
    try {
      failedPlan = (await client.renderEditingVersion(retryInput)).planId;
      await expect
        .poll(
          async () => (await client.getProject(projectId)).jobs.find((j) => j.planId === failedPlan)?.state,
          { timeout: 12000 },
        )
        .toBe("failed");
      const receipt = await client.reconcileMutation(projectId, retryInput.requestId);
      expect(receipt.mutation?.response).toMatchObject({ planId: failedPlan, version: 3 });
    } finally {
      await rename(source + ".unavailable", source);
    }
    const recovered = await client.renderEditingVersion({
      ...retryInput,
      requestId: "retry-after-restoring-media",
    });
    expect(recovered.planId).not.toBe(failedPlan!);
    await output(recovered.planId, "preview", path.join(mediaDir, "recovered.mp4"));

    const directory = project.workspace!.directory!;
    const relocated = directory + "-moved";
    await rename(directory, relocated);
    await symlink(relocated, directory, "dir");
    const exported = await client.renderEditingVersion({
      projectId,
      version: 3,
      purpose: "export",
      requestId: "export",
    });
    try {
      await expect
        .poll(
          async () =>
            (await client.getProject(projectId)).jobs.find(
              (j) => j.planId === exported.planId && j.kind === "export",
            )?.saveError,
          { timeout: 20000 },
        )
        .toContain("位置已变化");
      const reconciled = await client.reconcileMutation(projectId, "export");
      expect(reconciled.mutation?.response).toMatchObject({ planId: exported.planId });
    } finally {
      await unlink(directory);
      await rename(relocated, directory);
    }
    const retriedExport = await client.renderEditingVersion({
      projectId,
      version: 3,
      purpose: "export",
      requestId: "retry-publication",
    });
    expect(retriedExport.planId).toBe(exported.planId);
    const exportFile = await output(exported.planId, "export", "");
    await decodeCheck(exportFile);
    expect((await probeFrames(exportFile)).streams[0]?.nb_read_frames).toBe("60");
    expect((await readFile(exportFile)).length).toBeGreaterThan(1000);
    expect(await captions(exportFile)).toMatch(/00:00:00,680 --> 00:00:00,960\s+MANUAL/);
    expect(await meanLuma(initialFile, 1.64)).toBeGreaterThan(210);
    expect(await meanLuma(exportFile, 1.44)).toBeLessThan(60);
    const rms = (pcm: Buffer) => {
      let energy = 0;
      for (let i = 0; i < pcm.length; i += 2) energy += pcm.readInt16LE(i) ** 2;
      return Math.sqrt(energy / (pcm.length / 2));
    };
    const gain =
      rms(await decoded(exportFile, "audio", 1.08, 0.16)) /
      rms(await decoded(initialFile, "audio", 1.08, 0.16));
    expect(gain).toBeCloseTo(0.5, 1);
    expect((await client.getProject(projectId)).jobs.filter((job) => job.kind === "export")).toHaveLength(1);
    const audit = await client.getEditingState({ projectId, conversationId });
    expect(audit.renders.find((r) => r.planId === exported.planId)).toMatchObject({
      version: 3,
      purpose: "export",
    });
    expect(audit.renders.find((r) => r.planId === proposal.planId)).toMatchObject({
      version: 2,
      candidateId: candidate.candidateId,
      purpose: "preview",
    });
    const jobsBefore = (await client.getProject(projectId)).jobs.length;
    const undo = await client.changeEditingSequence({
      action: "undo",
      projectId,
      baseVersion: 3,
      requestId: "undo",
    });
    expect(undo.renders.findLast((r) => r.version === 4 && !r.range)).toMatchObject({
      version: 4,
      planId: manualRender.planId,
      projectedFrom: { version: 2 },
    });
    const redo = await client.changeEditingSequence({
      action: "redo",
      projectId,
      baseVersion: 4,
      requestId: "redo",
    });
    const provenance = { version: 2, candidateId: candidate.candidateId };
    expect(redo.renders.find((r) => r.version === 5 && r.planId === proposal.planId)).toMatchObject({
      projectedFrom: provenance,
    });
    const restored = await client.changeEditingSequence({
      action: "restore",
      projectId,
      baseVersion: 5,
      version: 5,
      requestId: "restore-redo",
    });
    expect(restored.renders.find((r) => r.version === 6 && r.planId === partial.planId)).toMatchObject({
      projectedFrom: { version: 3 },
      range: rpc.range,
    });
    expect(restored.renders.some((r) => r.purpose === "export" && r.version === 6)).toBe(false);
    const reuse = await client.renderEditingVersion({ ...rpc, version: 6, requestId: "restore-preview" });
    expect(reuse).toMatchObject({ version: 6, planId: partial.planId, projectedFrom: { version: 3 } });
    expect((await client.getProject(projectId)).jobs).toHaveLength(jobsBefore);
  } finally {
    client.close();
  }
}, 90000);
