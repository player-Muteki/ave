// Playwright marks the original page as permanently crashed. Query Electron
// for the replacement renderer and its isolated FilmCraft subframe instead.
export function restartRenderer(app) {
  return app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const pid = contents.getOSProcessId();
    if (pid <= 1 || pid === process.pid) throw new Error("Unexpected renderer");
    await new Promise((done, reject) => {
      const timeout = setTimeout(() => reject(new Error("Renderer did not recover")), 30_000);
      contents.once("did-finish-load", () => { clearTimeout(timeout); done(); });
      process.kill(pid, "SIGKILL");
    });
    if (pid === contents.getOSProcessId()) throw new Error("Did not replace renderer");
    const wait = (condition, timeout) => contents.executeJavaScript(`new Promise((resolve, reject) => {
      const watch = new MutationObserver(check);
      const timer = setTimeout(() => { watch.disconnect(); reject(new Error("Missing UI after restart")); }, ${timeout});
      watch.observe(document.body, { subtree: true, childList: true, attributes: true });
      function check() {
        if (${condition}) { clearTimeout(timer); watch.disconnect(); resolve(true); }
      }
      check();
    })`);
    await wait('document.querySelector("iframe") && !document.querySelector(".editor-cover")', 70_000);
    const lease = await contents.executeJavaScript('window.ave.call("cut.current", {})');
    const frame = contents.mainFrame.frames.find(frame => frame.url.startsWith("ave://cut/"));
    const clips = await frame.executeJavaScript('window.filmcraft.execute("sequence.inspect", {}).then(s => s.video[0].items.length)');
    await contents.executeJavaScript('document.querySelector(".top-actions .primary").click()');
    await wait('document.querySelector(".reviewing video")', 30_000);
    await contents.executeJavaScript(`new Promise((resolve, reject) => {
      const video = document.querySelector(".reviewing video");
      const timeout = setTimeout(() => reject(new Error("Restored media timed out")), 15000);
      function check() {
        if (video.error) reject(new Error("Restored media failed " + video.error.code));
        else if (video.readyState >= 2 && video.paused) resolve(true);
        else return;
        clearTimeout(timeout);
        video.removeEventListener("loadeddata", check);
        video.removeEventListener("error", check);
      }
      video.addEventListener("loadeddata", check);
      video.addEventListener("error", check);
      check();
    })`);
    const active = await contents.executeJavaScript('window.ave.call("cut.current", {})');
    return { lease, clips, active };
  });
}
