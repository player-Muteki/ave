const MAX_BYTES = 16 * 1024 * 1024;
const MAX_SIDE = 4096;
const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const invalid = () => new Error("图片无法解码为 PNG，请重新选择下载的透明背景 PNG。");

export async function validatePersonPng(file: File): Promise<void> {
  if (file.size > MAX_BYTES) throw new Error("人物 PNG 最大为 16 MiB，请缩小图片后重新选择。");
  const data = new DataView(await file.arrayBuffer());
  if (data.byteLength < 45 || !signature.every((byte, index) => data.getUint8(index) === byte) ||
      data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) throw invalid();
  const width = data.getUint32(16), height = data.getUint32(20);
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE)
    throw new Error("人物 PNG 的宽和高均须在 1 到 4096 像素之间，请调整尺寸后重新选择。");

  // Check the chunk boundaries before asking the browser to decode a static PNG.
  let complete = false;
  for (let offset = 8; offset <= data.byteLength - 12;) {
    const length = data.getUint32(offset);
    const kind = data.getUint32(offset + 4);
    offset += length + 12;
    if (offset > data.byteLength) throw invalid();
    if (kind === 0x6163544c) throw new Error("请选择单张静态人物 PNG。");
    if (kind === 0x49454e44) { complete = length === 0 && offset === data.byteLength; break; }
  }
  if (!complete) throw invalid();

  const bitmap = await createImageBitmap(file).catch(() => { throw invalid(); });
  const canvas = document.createElement("canvas");
  let hasBackground = false, hasPerson = false;
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw invalid();
    canvas.width = width;
    canvas.height = Math.min(64, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("无法在本机检查图片透明度，请重新打开 AVE 后重试。");
    ctx.globalCompositeOperation = "copy";
    for (let row = 0; row < height; row += canvas.height) {
      const rows = Math.min(canvas.height, height - row);
      ctx.drawImage(bitmap, 0, row, width, rows, 0, 0, width, rows);
      const pixels = ctx.getImageData(0, 0, width, rows).data;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] === 0) hasBackground = true;
        else hasPerson = true;
        if (hasBackground && hasPerson) return;
      }
    }
  } finally {
    bitmap.close();
    canvas.width = 0;
  }
  if (!hasPerson) throw new Error("这张 PNG 完全透明，请重新选择带有可见人物的图片。");
  throw new Error("这张 PNG 没有完全透明的背景区域，请重新选择透明背景人物 PNG。");
}
