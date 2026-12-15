import type { Checkout, Target } from "@ave/contracts";

type Media = Checkout["media"][number];
type RangeRequest = { index: number; start: number; end: number };
type Read = (start: number, end: number) => Promise<ArrayBuffer>;
type Get = (target: Target, init: RequestInit) => Promise<Response>;
const page = 1024 * 1024;

// FilmCraft v0.21.1 uses File.name, size and slice(a,b).arrayBuffer() to fill
// its 1 MiB demuxer cache. Only construct a real buffer for the requested page.
export function checkoutFile(media: Media, read: Read): File {
  const size = Number(media.source.bytes);
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("精剪素材大小无效");
  const offset = (n: number) => n < 0 ? Math.max(size + n, 0) : Math.min(size, n);
  async function load(start: number, end: number) {
    if (end - start > page) throw new Error("请按页读取素材");
    return end <= start ? new ArrayBuffer(0) : read(start, end);
  }
  return new class extends File {
    override get size() { return size; }
    override arrayBuffer() { return load(0, size); }
    override slice(from = 0, to = size, type = "") {
      const start = offset(from), end = offset(to);
      return new class extends Blob {
        override get size() { return Math.max(0, end - start); }
        override arrayBuffer() { return load(start, end); }
      }([], { type });
    }
  }([], media.file, { type: media.source.mediaType });
}

// The unprivileged frame can name only a slot in this checkout. Resolve both
// the project revision and the source ID in the parent, never from a message.
export async function readRange(checkout: Checkout, { index, start, end }: RangeRequest, signal: AbortSignal, get: Get) {
  if (![index, start, end].every(Number.isSafeInteger) || index < 0 || index >= checkout.media.length ||
      start < 0 || end <= start || end - start > page) throw new Error("素材读取区间无效");
  const { asset, source } = checkout.media[index];
  if (end > Number(source.bytes)) throw new Error("素材读取越界");
  const span = start + "-" + (end - 1);
  const response = await get({ kind: "source", project: checkout.project, revision: checkout.revision, asset, rendition: "edit" },
    { signal, headers: { Range: "bytes=" + span } });
  if (response.status !== 206 || response.headers.get("content-range") !== "bytes " + span + "/" + source.bytes ||
      response.headers.get("content-length") !== String(end - start) || response.headers.get("etag") !== '"' + source.sha256 + '"') {
    await response.body?.cancel();
    throw new Error("素材版本或区间不匹配");
  }
  const data = await response.arrayBuffer();
  if (data.byteLength !== end - start) throw new Error("素材传输中断");
  return data;
}
