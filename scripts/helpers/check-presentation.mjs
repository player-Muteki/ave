import assert from "node:assert/strict";

// currentTime is only the requested seek position. Check which decoded frames
// Chromium actually submits to the compositor after stepping in both directions.
export async function checkPresentation(page, click) {
  await page.evaluate(() => {
    window.presented = {};
    window.stopSampling = [];
    for (const [name, label, start] of [["source", "原片", 0], ["program", "成片预览", 12]]) {
      const movie = document.querySelector('video[aria-label="' + label + '"]');
      let id;
      const sample = (_, meta) => {
        window.presented[name] = Math.round(meta.mediaTime * 24) + start;
        id = movie.requestVideoFrameCallback(sample);
      };
      id = movie.requestVideoFrameCallback(sample);
      window.stopSampling.push(() => movie.cancelVideoFrameCallback(id));
    }
  });
  try {
    let previous = 24;
    for (const frame of [25, 26, 27, 28, 29, 30, 29, 28, 27, 26, 25]) {
      await click(frame > previous ? "下一帧" : "上一帧");
      await page.waitForFunction(n => window.presented.source === n && window.presented.program === n,
        frame, { timeout: 3000 }).catch(() => {});
      assert.deepEqual(await page.evaluate(() => window.presented), { source: frame, program: frame });
      previous = frame;
    }
  } finally {
    await page.evaluate(() => {
      for (const stop of window.stopSampling) stop();
      delete window.presented;
      delete window.stopSampling;
    });
  }
}
