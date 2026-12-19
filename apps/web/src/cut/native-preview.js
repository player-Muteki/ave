/** Pure range and response checks for the daemon-backed native preview panel. */

export function nativePreviewRange(frame, format, fps, durationFrames) {
  if (format !== "png" && format !== "h264") throw new Error("未知预览格式");
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error("预览帧号无效");
  if (!Number.isFinite(fps) || fps <= 0) throw new Error("工程帧率无效");
  if (!Number.isSafeInteger(durationFrames) || durationFrames <= 0) throw new Error("工程还没有可预览的帧");
  if (frame >= durationFrames) throw new Error("预览帧超出成片范围");
  const end = format === "png"
    ? frame + 1
    : Math.min(durationFrames, frame + Math.max(1, Math.round(fps)));
  return [frame, end];
}

/** Render at the exact revision on screen and return a main-process stream URL. */
export async function renderNativePreview(call, urlFor, input) {
  const {
    projectId, revision, frame, format, fps, durationFrames, burnCaptions = true,
  } = input;
  const range = nativePreviewRange(frame, format, fps, durationFrames);
  const result = await call("native.preview.render", {
    project: projectId, revision, range, format, burnCaptions,
  });
  const mediaType = format === "png" ? "image/png" : "video/mp4";
  if (!result || result.project !== projectId || result.revision !== revision ||
      typeof result.id !== "string" || !result.id || result.blob?.mediaType !== mediaType) {
    throw new Error("预览响应与当前工程修订不符，请重新同步");
  }
  const url = urlFor({ project: projectId, id: result.id });
  if (typeof url !== "string" || !url) throw new Error("预览流地址不可用");
  return { ...result, url, range, format };
}
