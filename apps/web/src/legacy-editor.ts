import { LEGACY_EDITOR_PROTOCOL, isLegacyEditorReply, type LegacyEditorPause } from "@ave/contracts";

export function pauseLegacyEditor(frame: Window, sessionId: string): Promise<void> {
  const request: LegacyEditorPause = { protocol: LEGACY_EDITOR_PROTOCOL, action: "pause", requestId: crypto.randomUUID(), sessionId };
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    const finish = (success: boolean) => {
      clearTimeout(timer);
      port1.close();
      if (success) resolve();
      else reject(new Error("旧草稿编辑器尚未确认停止播放，请打开旧稿并暂停。"));
    };
    const timer = setTimeout(() => finish(false), 3000);
    port1.onmessage = ({ data }) => finish(isLegacyEditorReply(data, request) && data.status === "paused");
    try { frame.postMessage(request, "ave-editor://local", [port2]); }
    catch { port2.close(); finish(false); }
  });
}
