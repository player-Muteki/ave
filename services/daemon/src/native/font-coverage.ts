import { editorFailure } from "@ave/contracts";

type HasGlyph = (codePoint: number) => boolean;

function bmpTable(data: Buffer): HasGlyph {
  const segments = data.readUInt16BE(6) / 2;
  const starts = 16 + segments * 2;
  const deltas = starts + segments * 2;
  const offsets = deltas + segments * 2;
  if (!Number.isInteger(segments) || offsets + segments * 2 > data.length) throw new Error("invalid cmap");
  return codePoint => {
    if (codePoint > 0xffff) return false;
    for (let segment = 0; segment < segments; segment++) {
      const index = segment * 2;
      if (codePoint > data.readUInt16BE(14 + index)) continue;
      const start = data.readUInt16BE(starts + index);
      if (codePoint < start) return false;
      const delta = data.readInt16BE(deltas + index);
      const location = offsets + index;
      const offset = data.readUInt16BE(location);
      if (!offset) return ((codePoint + delta) & 0xffff) !== 0;
      const glyph = data.readUInt16BE(location + offset + (codePoint - start) * 2);
      return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
    }
    return false;
  };
}

function unicodeTable(data: Buffer): HasGlyph {
  const count = data.readUInt32BE(12);
  if (16 + count * 12 > data.length) throw new Error("invalid cmap");
  return codePoint => {
    let low = 0, high = count - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const offset = 16 + middle * 12;
      const start = data.readUInt32BE(offset);
      const end = data.readUInt32BE(offset + 4);
      if (codePoint < start) high = middle - 1;
      else if (codePoint > end) low = middle + 1;
      else return data.readUInt32BE(offset + 8) + codePoint - start !== 0;
    }
    return false;
  };
}

/** Read Unicode coverage for the first face, matching the render's fontfile. */
export function fontCoverage(bytes: Uint8Array, fontId: string): HasGlyph {
  try {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const face = data.toString("ascii", 0, 4) === "ttcf" ? data.readUInt32BE(12) : 0;
    const tableCount = data.readUInt16BE(face + 4);
    for (let i = 0; i < tableCount; i++) {
      const entry = face + 12 + i * 16;
      if (data.toString("ascii", entry, entry + 4) !== "cmap") continue;
      const offset = data.readUInt32BE(entry + 8);
      const end = offset + data.readUInt32BE(entry + 12);
      if (end > data.length) break;
      const cmap = data.subarray(offset, end);
      const mappings: HasGlyph[] = [];
      for (let j = 0; j < cmap.readUInt16BE(2); j++) {
        const record = 4 + j * 8;
        const platform = cmap.readUInt16BE(record);
        const encoding = cmap.readUInt16BE(record + 2);
        if (platform !== 0 && (platform !== 3 || (encoding !== 1 && encoding !== 10))) continue;
        const start = cmap.readUInt32BE(record + 4);
        const format = cmap.readUInt16BE(start);
        if (format !== 4 && format !== 12) continue;
        const length = format === 4 ? cmap.readUInt16BE(start + 2) : cmap.readUInt32BE(start + 4);
        if (start + length > cmap.length) throw new Error("invalid cmap");
        const table = cmap.subarray(start, start + length);
        mappings.push(format === 4 ? bmpTable(table) : unicodeTable(table));
      }
      if (mappings.length) return codePoint => {
        try { return mappings.some(has => has(codePoint)); }
        catch { editorFailure("INVALID_ARGUMENT", `字体 ${fontId} 的字符映射损坏`); }
      };
    }
  } catch {
    editorFailure("INVALID_ARGUMENT", `字体 ${fontId} 的字符映射损坏`);
  }
  editorFailure("CAPABILITY_UNAVAILABLE", `字体 ${fontId} 没有受支持的 Unicode 字符映射`);
}
