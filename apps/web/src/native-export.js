const FORMATS = new Set(["h264", "hevc", "prores", "png", "lossless", "wav", "flac"]);

/** Build an export request from the exact project head shown by the panel. */
export function nativeExportRequest(project, input) {
  if (!project?.id || !project?.revision?.id) throw new Error("请先同步原生工程");
  if (!FORMATS.has(input.format)) throw new Error("未知导出格式");
  const audioOnly = input.format === "wav" || input.format === "flac";
  const quality = input.format === "h264" || input.format === "hevc" ? Number(input.quality) : undefined;
  if (quality !== undefined && (!Number.isSafeInteger(quality) || quality < 0 || quality > 100)) {
    throw new Error("编码质量须为 0–100 的整数");
  }
  let range;
  if (input.format === "png") {
    const frame = Number(input.frame);
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error("PNG 导出帧号无效");
    range = [frame, frame + 1];
  }
  if (typeof input.requestId !== "string" || !input.requestId || input.requestId.length > 128) {
    throw new Error("导出请求 ID 无效");
  }
  return {
    project: project.id,
    revision: project.revision.id,
    ...(range ? { range } : {}),
    format: input.format,
    ...(quality !== undefined ? { quality } : {}),
    burnCaptions: audioOnly ? false : input.burnCaptions !== false,
    requestId: input.requestId,
  };
}

export function newRequestId() {
  if (typeof globalThis.crypto?.randomUUID !== "function") throw new Error("当前环境无法生成请求 ID");
  return globalThis.crypto.randomUUID();
}
