import { expect, it } from "vitest";
import { cutSession } from "../src/cut/cut-session.js";

it("keeps undo steps separate from explicitly staged versions", () => {
  const session = cutSession("a", { id: "source" }, 3);
  const drag = Symbol();
  session.save({ fps: 24 }, "帧率");
  session.save({ markers: [1] }, "移动", drag);
  session.save({ markers: [2] }, "移动", drag);
  expect(session.read().history).toHaveLength(3);
  expect(session.read().versions).toHaveLength(1);
  session.checkpoint();
  session.checkpoint();
  expect(session.read().versions).toHaveLength(2);
  session.set({ cursor: 1 });
  session.save({ markers: [0] }, "新标记");
  expect(session.read().versions[0].markers).toEqual([2]);
  session.checkpoint();
  expect(session.read().versions).toHaveLength(3);
  expect(cutSession("b", { id: "source" }, 3).read().versions).toHaveLength(1);
});
