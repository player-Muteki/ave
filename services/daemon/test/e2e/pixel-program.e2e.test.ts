import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { clipDraft, createHarness, deliver, importMedia, probeFrames } from "./harness.js";

const exec = promisify(execFile);
const harness = createHarness();
afterEach(() => harness.cleanup());

async function rgb(file: string, seconds: number, x: number) {
  const { stdout } = await exec("ffmpeg", [
    "-loglevel", "error", "-ss", String(seconds), "-i", file,
    "-vf", `format=rgb24,crop=1:1:${x}:36`, "-frames:v", "1", "-f", "rawvideo", "-",
  ], { encoding: "buffer" });
  expect(stdout.length).toBe(3);
  return [...stdout];
}

function expectColor(actual: number[], expected: number[]) {
  // Two H.264 encodes and the RGB/YUV round trip may shift colour by a few codes.
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(actual[channel]! - expected[channel]!)).toBeLessThan(10);
  }
}

describe("approved programmable picture edits", () => {
  it("renders sampled channels and a spatial, animated, time-limited edit through preview and export", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-pixel-program-", "mediaDir");
    const file = path.join(mediaDir, "panels.mp4");
    await exec("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i",
      "color=c=0xCC3355:s=128x72:r=20:d=2,drawbox=x=64:y=0:w=64:h=72:color=0x2266CC:t=fill",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file,
    ]);
    const project = await client.createProject({ requestId: "pp-project", title: "Pixel programs" });
    const asset = await importMedia(client, project.projectId, file, "pp-import");
    const snapshot = await client.getProject(project.projectId);
    const left = await rgb(file, 0, 28);
    const right = await rgb(file, 0, 100);

    const mirror = clipDraft(snapshot, asset, { tag: "mirror", intent: "Mirror and exchange red and blue" });
    mirror.trimOperations[0]!.pixelProgram = {
      red: "sampleB(1-x,y)", green: "sampleG(1-x,y)", blue: "sampleR(1-x,y)",
    };
    const mirrored = await deliver(client, mirror, mediaDir, "mirror");
    expectColor(await rgb(mirrored, 0.8, 28), [right[2]!, right[1]!, right[0]!]);
    expectColor(await rgb(mirrored, 0.8, 100), [left[2]!, left[1]!, left[0]!]);

    const timed = clipDraft(snapshot, asset, { tag: "window", intent: "Animate the left half during a time selection" });
    const first = timed.trimOperations[0]!;
    const second = { ...first, order: "2", opId: "op-second", clipId: "clip-second" };
    const half = { num: "1", den: "2" };
    const rest = { start: half, duration: { num: "3", den: "2" } };
    first.recordRange = { ...first.recordRange, duration: half };
    first.sourceRange = { ...first.sourceRange, duration: half };
    second.recordRange = rest;
    second.sourceRange = rest;
    second.pixelProgram = {
      red: "if(lt(x,0.5),lt(t,1),r)", green: "if(lt(x,0.5),1-lt(t,1),g)", blue: "if(lt(x,0.5),0,b)",
      activeRange: { start: { num: "3", den: "4" }, duration: { num: "3", den: "4" } },
    };
    timed.trimOperations.push(second);
    const masked = await deliver(client, timed, mediaDir, "window");
    for (const seconds of [0.25, 0.7, 1.5, 1.9]) expectColor(await rgb(masked, seconds, 28), left);
    expectColor(await rgb(masked, 0.75, 28), [255, 0, 0]);
    expectColor(await rgb(masked, 1, 28), [0, 255, 0]);
    expectColor(await rgb(masked, 1.25, 100), right);
    const probe = await probeFrames(masked, "width,height,avg_frame_rate,nb_read_frames");
    expect(probe.streams[0]).toMatchObject({ width: 128, height: 72, avg_frame_rate: "20/1", nb_read_frames: "40" });
    client.close();
  }, 120_000);

  it("retains the transparency of an edited upper-track clip inside and outside its active range", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-pixel-overlay-", "mediaDir");
    const base = path.join(mediaDir, "base.mp4");
    const layer = path.join(mediaDir, "alpha.mov");
    await exec("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=128x72:r=20:d=2", "-c:v", "libx264", base,
    ]);
    await exec("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i",
      "nullsrc=s=128x72:r=20:d=2,format=gbrap,geq=r=255:g=128:b=0:a='if(lt(X,W/2),255,0)'",
      "-c:v", "qtrle", layer,
    ]);
    const project = await client.createProject({ requestId: "alpha-project", title: "Compositing" });
    const baseAsset = await importMedia(client, project.projectId, base, "base");
    const overlayAsset = await importMedia(client, project.projectId, layer, "overlay");
    const snapshot = await client.getProject(project.projectId);
    const draft = clipDraft(snapshot, baseAsset, { tag: "base", intent: "Change the visible part of the overlay" });
    const overlay = clipDraft(snapshot, overlayAsset, { tag: "overlay", intent: "Overlay" }).trimOperations[0]!;
    draft.trimOperations.push({
      ...overlay, trackId: "v2",
      pixelProgram: { red: "0", green: "1", blue: "0",
        activeRange: { start: { num: "1", den: "2" }, duration: { num: "1", den: "1" } } },
    });
    const edited = await deliver(client, draft, mediaDir, "alpha");
    expectColor(await rgb(edited, 0.3, 28), [255, 128, 0]);
    expectColor(await rgb(edited, 0.8, 28), [0, 255, 0]);
    expectColor(await rgb(edited, 0.3, 100), [0, 0, 255]);
    expectColor(await rgb(edited, 0.8, 100), [0, 0, 255]);
    client.close();
  }, 120_000);
});
