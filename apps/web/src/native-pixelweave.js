/** Pure request builders for the daemon-mediated Pixelweave panel. */
const SHA256 = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function hash(value, name = "sourceSha256") {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${name} 无效`);
  return value;
}

function requestId(value) {
  if (typeof value !== "string" || !REQUEST_ID.test(value)) throw new Error("requestId 无效");
  return value;
}

export function pixelweaveCandidateBase(projectId, candidate, sourceSha256) {
  if (typeof projectId !== "string" || !projectId || !candidate ||
      typeof candidate.id !== "string" || typeof candidate.head !== "string" ||
      !Number.isInteger(candidate.version) || candidate.version < 1) {
    throw new Error("候选版本无效，请先同步");
  }
  if (candidate.status && candidate.status !== "open") throw new Error("候选已关闭，请先同步");
  return {
    project: projectId,
    candidate: candidate.id,
    expectedVersion: candidate.version,
    revision: candidate.head,
    sourceSha256: hash(sourceSha256),
  };
}

function region(value, name, allowEmpty = false) {
  if (!value || typeof value !== "object") throw new Error(`${name} 无效`);
  const result = {};
  for (const key of ["x", "y", "width", "height"]) {
    const number = value[key];
    if (!Number.isInteger(number) || number < 0 || number > 1024 ||
        ((key === "width" || key === "height") && !allowEmpty && number < 1)) {
      throw new Error(`${name} 的 ${key} 无效`);
    }
    result[key] = number;
  }
  return result;
}

function frameRange(value) {
  if (!Array.isArray(value) || value.length !== 2 ||
      !value.every(item => Number.isInteger(item) && item >= 0) || value[1] <= value[0]) {
    throw new Error("图层帧区间必须是非空的 [start, end)");
  }
  return [value[0], value[1]];
}

export function pixelweaveObserveView(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("observe 参数无效");
  const allowed = new Set(["crop", "zoom", "sampleMetrics", "includePixels", "returnInlineImage"]);
  if (Object.keys(value).some(key => !allowed.has(key)) ||
      (value.includePixels !== undefined && value.includePixels !== false) ||
      (value.returnInlineImage !== undefined && value.returnInlineImage !== false)) {
    throw new Error("observe 只接受有界只读参数");
  }
  const result = { includePixels: false, returnInlineImage: false };
  if (value.crop !== undefined) {
    if (!Array.isArray(value.crop) || value.crop.length !== 4 ||
        !value.crop.every(item => Number.isInteger(item) && item >= 0 && item <= 1024) ||
        value.crop[2] < 1 || value.crop[3] < 1) throw new Error("observe 裁剪区域无效");
    result.crop = [...value.crop];
  }
  if (value.zoom !== undefined) {
    if (typeof value.zoom !== "number" || !Number.isFinite(value.zoom) || value.zoom < 1 || value.zoom > 4) {
      throw new Error("observe 缩放无效");
    }
    result.zoom = value.zoom;
  }
  if (value.sampleMetrics !== undefined) {
    if (typeof value.sampleMetrics !== "boolean") throw new Error("sampleMetrics 无效");
    result.sampleMetrics = value.sampleMetrics;
  }
  return result;
}

export function pixelweaveObserveRequest(projectId, candidate, sourceSha256, observe) {
  return {
    ...pixelweaveCandidateBase(projectId, candidate, sourceSha256),
    observe: pixelweaveObserveView(observe),
  };
}

export function pixelweavePrepareRequest({
  projectId, candidate, sourceSha256, requestId: id, frame = 0,
  bounds, protect, frames, trackId, intent, changes, precision, observe,
}) {
  if (frame !== 0) throw new Error("当前只开放 PNG 首帧精修");
  if (precision !== undefined && precision !== "srgb8-derived") throw new Error("精确度未开放");
  if (typeof trackId !== "string" || !IDENTIFIER.test(trackId)) throw new Error("图层轨道无效");
  if (typeof intent !== "string" || !intent.trim() || intent.length > 512) throw new Error("精修目的无效");
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 16) {
    throw new Error("每批需要 1 至 16 项矢量修改");
  }
  const vetted = changes.map(change => {
    const guide = change?.guide;
    const featherPx = guide?.featherPx;
    if (!change || change.kind !== "vector" || typeof change.id !== "string" || !IDENTIFIER.test(change.id) ||
        !guide || typeof guide.svg !== "string" || !guide.svg ||
        guide.svg.length > 262144 || typeof guide.opacity !== "number" ||
        !Number.isFinite(guide.opacity) || guide.opacity < 0 || guide.opacity > 1 ||
        (featherPx !== undefined && (typeof featherPx !== "number" || !Number.isFinite(featherPx) ||
          featherPx < 0 || featherPx > 32)) ||
        (guide.matchCamera !== undefined && typeof guide.matchCamera !== "boolean")) {
      throw new Error("只有已验收的 vector 图元及参数可以提交");
    }
    return {
      id: change.id,
      kind: "vector",
      guide: {
        svg: guide.svg,
        opacity: guide.opacity,
        ...(featherPx !== undefined ? { featherPx } : {}),
        ...(guide.matchCamera !== undefined ? { matchCamera: guide.matchCamera } : {}),
      },
    };
  });
  return {
    ...pixelweaveCandidateBase(projectId, candidate, sourceSha256),
    requestId: requestId(id),
    frame: 0,
    bounds: region(bounds, "授权区域"),
    protect: region(protect, "保护区域", true),
    frames: frameRange(frames),
    trackId,
    intent: intent.trim(),
    changes: vetted,
    ...(precision !== undefined ? { precision } : {}),
    ...(observe !== undefined ? { observe: pixelweaveObserveView(observe) } : {}),
  };
}

export function pixelweaveMediaRequest(tool, { projectId, candidate, sourceSha256, requestId: id, referenceSha256 }) {
  if (tool !== "convert" && tool !== "render") throw new Error("未知的 PixelWeave 媒体工具");
  return {
    ...pixelweaveCandidateBase(projectId, candidate, sourceSha256),
    requestId: requestId(id),
    ...(tool === "render" ? { referenceSha256: hash(referenceSha256, "referenceSha256") } : {}),
  };
}

export function pixelweaveAssetForSha(snapshot, sha256) {
  const asset = snapshot?.assets?.find(item => item.sha256 === sha256);
  if (!asset) throw new Error("新素材尚未出现在候选快照中，请先同步");
  return asset;
}

export function pixelweaveNextOrder(snapshot) {
  let next = 0;
  for (const track of snapshot?.sequence?.tracks ?? []) {
    if (track.kind !== "graphic") continue;
    for (const layer of track.layers) {
      if (Number.isSafeInteger(layer.order) && layer.order >= next) next = layer.order + 1;
    }
  }
  if (!Number.isSafeInteger(next)) throw new Error("图层顺序已耗尽");
  return next;
}

export function pixelweaveLayerRequest({
  projectId, candidate, assetId, trackId, frames, size, order, requestId: id,
}) {
  if (typeof assetId !== "string" || !IDENTIFIER.test(assetId) ||
      typeof trackId !== "string" || !IDENTIFIER.test(trackId)) throw new Error("图层素材或轨道无效");
  if (!Array.isArray(size) || size.length !== 2 ||
      !size.every(item => Number.isInteger(item) && item > 0 && item <= 1024)) {
    throw new Error("只有已核实尺寸的 PNG 可以放置");
  }
  if (!Number.isSafeInteger(order) || order < 0) throw new Error("图层顺序无效");
  const request = requestId(id);
  return {
    project: projectId,
    candidate: candidate.id,
    expectedVersion: candidate.version,
    requestId: request,
    label: "PixelWeave 图层",
    operations: [{
      op: "layer.place",
      layerId: `pw-ui-${request}`,
      trackId,
      frames: frameRange(frames),
      order,
      assetId,
      sourceRevision: candidate.head,
      sourceFrame: 0,
      sourceBounds: [0, 0, size[0], size[1]],
    }],
  };
}

export function pixelweaveEvidenceText(value) {
  const text = JSON.stringify(value, null, 2) ?? "{}";
  return text.length > 20000 ? `${text.slice(0, 20000)}\n…（仅显示前 20000 字符）` : text;
}
