/** Daemon-generated, single-channel PNG masks for a Pixelweave job. */
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { editorFailure } from "@ave/contracts";
import type { Bounds } from "./pixelweave.js";

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  return crc >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** Write an 8-bit grayscale mask; protected masks may be explicitly empty. */
export async function writeRegionMask(
  file: string,
  size: readonly [number, number],
  region: Bounds,
  options: { readonly allowEmpty?: boolean } = {},
): Promise<void> {
  const [width, height] = size;
  const validSize = [width, height].every(value =>
    Number.isSafeInteger(value) && value > 0 && value <= 4096);
  const validRegion = [region.x, region.y, region.width, region.height].every(Number.isSafeInteger) &&
    region.x >= 0 && region.y >= 0 && region.width >= 0 && region.height >= 0 &&
    (options.allowEmpty || (region.width > 0 && region.height > 0)) &&
    region.x + region.width <= width && region.y + region.height <= height;
  if (!validSize || !validRegion) {
    editorFailure("INVALID_ARGUMENT", "PixelWeave 蒙版区域超出源图范围");
  }
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = region.y; y < region.y + region.height; y++) {
    const row = y * (width + 1) + 1;
    raw.fill(255, row + region.x, row + region.x + region.width);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  await writeFile(file, png, { mode: 0o600 });
}
