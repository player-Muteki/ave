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
    profileName: () => invoke("profile-name"),
    chatMedia: (settings, tokens) => invoke("chat-media", settings, tokens),
    releaseAttachments: tokens => invoke("release-attachments", tokens),
    chooseAttachments: dropped => {
      const paths = drop;
      drop = undefined;
      return invoke("choose-attachments", dropped ? paths ?? [] : undefined);
    },
    openWeb: href => invoke("open-web", href),
    status: () => invoke("status"),
    lan: enabled => invoke("lan", enabled),
    call: (method, params) => invoke("call", method, params),
    nativePreview: target => "ave://studio/native-preview/" + encodeURIComponent(JSON.stringify(target)),
    createNativeProject: (settings, dropped) => {
      const paths = drop;
      drop = undefined;
      return invoke("create-native", settings, dropped ? paths ?? [] : undefined);
    },
    saveNativeExport: target => invoke("save-native-export", target),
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
