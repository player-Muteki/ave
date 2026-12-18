import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repository } from "../src/process.js";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";

const code = `
import av, numpy as np, socket, os
from PIL import Image
for access in (lambda: open('/etc/hosts'), lambda: open('other','w'), lambda: socket.create_connection(('127.0.0.1',9)), os.fork):
    try:
        access()
    except PermissionError:
        continue
    raise AssertionError('sandbox')
with av.open(output, 'w') as movie:
    stream = movie.add_stream('mpeg4', rate=24)
    stream.width, stream.height = 320, 180
    for i in range(24):
        frame = av.VideoFrame.from_ndarray(np.full((180,320,3), i*10, dtype=np.uint8), format='rgb24')
        movie.mux(stream.encode(frame))
    movie.mux(stream.encode())
`;

it.skipIf(!existsSync(join(repository, ".tools/python-runtime/bin/python3.12")))("runs isolated Python, reviews a draft and reads back the saved video", async () => {
  const notes = { rhythm: "一秒", continuity: "渐变", light: "灰度", captions: "无字幕", audio: "静音" };
  const { options } = await localModel([
    { tool: "python_execute", input: { code } },
    { tool: "filmcraft_inspect", input: { kind: "critique", round: 1, verdict: "pass", notes } },
    "已生成。",
  ]);
  const s = await studio({ models: options });
  const p = await s.createProject({ name: "渐变", width: 320, height: 180, fps: 24 });
  const turn = s.ask(p.id, p.version, { mode: "edit", text: "用 Python 做一秒渐变" });
  await s.waitForTurn(turn.id);
  const draft = s.project(p.id);
  expect(draft.selfReview).toBe("pass");
  const saved = await s.commitVersion(p.id, draft.version);
  const result = await s.python(p.id, saved.version, "import av; print(len(list(av.open(inputs[0]).decode(video=0))))", [saved.assets[0].id]);
  expect(result.stdout.trim()).toBe("24");
}, 60000);
