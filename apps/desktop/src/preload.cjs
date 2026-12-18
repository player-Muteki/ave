const { contextBridge, ipcRenderer, webUtils } = require("electron");

if (process.isMainFrame && location.href === "ave://studio/index.html") {
  if (process.platform === "darwin") {
    addEventListener("DOMContentLoaded", () => { document.documentElement.dataset.mac = "true"; }, { once: true });
  }
  const invoke = async (channel, ...args) => {
    const reply = await ipcRenderer.invoke("ave:" + channel, ...args);
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  };
  const listen = channel => callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ave:" + channel, listener);
    return () => ipcRenderer.removeListener("ave:" + channel, listener);
  };

  // File paths never enter the page world, including during a drag.
  let drop;
  addEventListener("drop", event => {
    if (!event.isTrusted || !event.dataTransfer?.files.length) return;
    const paths = Array.from(event.dataTransfer.files, file => webUtils.getPathForFile(file)).filter(Boolean);
    drop = paths;
    setTimeout(() => { if (drop === paths) drop = undefined; }, 1000);
  }, true);

  contextBridge.exposeInMainWorld("ave", {
    capture: (params, bytes) => invoke("capture", params, bytes),
    status: () => invoke("status"),
    lan: enabled => invoke("lan", enabled),
    call: (method, params) => invoke("call", method, params),
    media: target => "ave://studio/media/" + encodeURIComponent(JSON.stringify(target)),
    localProfile: () => invoke("local-profile"),
    getSources: project => invoke("get-sources", project),
    workspaceVideos: project => invoke("workspace-videos", project),
    chooseSource: () => invoke("choose-source"),
    setSources: (project, folders, memory) => invoke("set-sources", project, folders, memory),
    selectMedia: (project, audio) => invoke("select-media", project, audio),
    attach: (ref, token) => invoke("attach", ref, token),
    importFiles: (ref, dropped) => {
      const paths = drop;
      drop = undefined;
      return invoke("import", ref, dropped ? paths ?? [] : undefined);
    },
    saveFilm: (job, part) => invoke("save-film", job, part),
    cancelTransfer: () => invoke("cancel"),
    onEvent: listen("event"),
    onStatus: listen("status"),
    onTransfer: listen("transfer"),
    onSelect: listen("select"),
    onPause: listen("pause"),
    onClose: listen("closing"),
    minimize: () => invoke("minimize"),
    close: () => invoke("close"),
  });
}
