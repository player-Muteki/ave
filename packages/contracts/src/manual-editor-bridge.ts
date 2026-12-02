/** Only playback can cross the recovered standalone editor's frame boundary. */
export const LEGACY_EDITOR_PROTOCOL = "ave.editor-playback/v1";
export interface LegacyEditorPause {
  protocol: typeof LEGACY_EDITOR_PROTOCOL;
  action: "pause";
  sessionId: string;
  requestId: string;
}
export interface LegacyEditorReply {
  protocol: typeof LEGACY_EDITOR_PROTOCOL;
  sessionId: string;
  requestId: string;
  status: "paused" | "failed";
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isLegacyEditorPause(value: unknown, sessionId: string): value is LegacyEditorPause {
  const data = value as Partial<LegacyEditorPause> | null;
  return !!data && Object.keys(data).length === 4 && data.protocol === LEGACY_EDITOR_PROTOCOL &&
    data.action === "pause" && uuid.test(sessionId) && data.sessionId === sessionId &&
    typeof data.requestId === "string" && uuid.test(data.requestId);
}
export function isLegacyEditorReply(value: unknown, request: LegacyEditorPause): value is LegacyEditorReply {
  const data = value as Partial<LegacyEditorReply> | null;
  return !!data && Object.keys(data).length === 4 && data.protocol === LEGACY_EDITOR_PROTOCOL &&
    data.sessionId === request.sessionId && data.requestId === request.requestId &&
    (data.status === "paused" || data.status === "failed");
}
