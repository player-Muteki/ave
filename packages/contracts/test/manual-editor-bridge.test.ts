import { expect, it } from "vitest";
import { LEGACY_EDITOR_PROTOCOL, isLegacyEditorPause, isLegacyEditorReply, type LegacyEditorPause } from "../src/manual-editor-bridge.js";

it("accepts a single playback request and binds its reply to the same frame session and request", () => {
  const request: LegacyEditorPause = {
    protocol: LEGACY_EDITOR_PROTOCOL, action: "pause",
    sessionId: "8eaa2318-39d2-4004-8737-c26de11c2ef3", requestId: "9a358262-eb7d-436f-be67-6a2bb32f8810",
  };
  expect(isLegacyEditorPause(request, request.sessionId)).toBe(true);
  expect(isLegacyEditorPause(request, request.requestId)).toBe(false);
  expect(isLegacyEditorPause({ ...request, action: "save" }, request.sessionId)).toBe(false);
  expect(isLegacyEditorPause({ ...request, projectId: "another" }, request.sessionId)).toBe(false);
  const reply = { protocol: LEGACY_EDITOR_PROTOCOL, sessionId: request.sessionId, requestId: request.requestId, status: "paused" };
  expect(isLegacyEditorReply(reply, request)).toBe(true);
  expect(isLegacyEditorReply({ ...reply, requestId: request.sessionId }, request)).toBe(false);
});
