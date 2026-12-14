import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

it.runIf(process.env.AVE_TEST_NATIVE === "1")("stops the live native FilmCraft player, saves edits and closes its isolated window", async () => {
  const s = await studio();
  const first = await s.createProject({ name: "原生窗口" });
  const p = await s.importFile(first.id, 1, await testClip(s.root));
  const room = await s.enterCut(p.id, p.version, "native");
  const bridge = s.cut.get(p.id, room.id).native!;
  const clip = p.timeline.tracks[0].clips[0].id;
  expect(await bridge.inspect()).toMatchObject({ control: { listening: true } });
  await bridge.command("timeline.razor", { frame: 13 });
  await bridge.command("timeline.select", { clips: [clip], linked: false, add: false, toggle: false });
  await bridge.command("playhead.set", { frame: 9 });
  const frame = await bridge.screenshot();
  expect(frame.length).toBeGreaterThan(20_000);
  if (process.env.AVE_NATIVE_SCREEN) await writeFile(process.env.AVE_NATIVE_SCREEN, frame);
  const next = await s.saveCut({ project: p.id, version: p.version, lease: room.id, cursor: p.cursor, leave: true });
  expect(next.timeline.tracks[0].clips).toHaveLength(2);
  expect(next.cursor).toEqual({ frame: 9, selection: [clip] });
  expect(bridge.running).toBe(false);
  const film = await s.waitForJob((await s.preview(p.id, next.version)).id);
  expect(film.status).toBe("succeeded");
  expect((await s.navigate(p.id, next.version, "undo")).revision).toEqual(p.revision);
}, 120_000);
