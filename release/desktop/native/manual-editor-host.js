import { isLegacyEditorPause } from "../../../packages/contracts/src/manual-editor-bridge.ts";

const sessionId = new URLSearchParams(location.hash.slice(1)).get("session") ?? "";
window.addEventListener("message", async (event) => {
  const request = event.data;
  if (event.source !== window.parent || !["null", "file://"].includes(event.origin) ||
      event.ports.length !== 1 || !isLegacyEditorPause(request, sessionId)) return;
  const port = event.ports[0];
  let status = "paused";
  try {
    const result = await window.filmcraft?.request("ui.playback", { action: "stop" });
    if (result?.ok === false) status = "failed";
  } catch { status = "failed"; }
  port.postMessage({ protocol: request.protocol, requestId: request.requestId, sessionId, status });
  port.close();
});
