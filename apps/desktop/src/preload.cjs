const { contextBridge, ipcRenderer, webUtils } = require("electron");

if (process.isMainFrame && location.href === "ave://studio/index.html") {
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
    status: () => invoke("status"),
    lan: enabled => invoke("lan", enabled),
    call: (method, params) => invoke("call", method, params),
    media: target => "ave://studio/media/" + encodeURIComponent(JSON.stringify(target)),
    importFiles: (ref, dropped) => {
      const paths = drop;
      drop = undefined;
      return invoke("import", ref, dropped ? paths ?? [] : undefined);
    },
    saveCut: (params, bytes) => invoke("save-cut", params, bytes),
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
