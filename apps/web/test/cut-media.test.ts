import { expect, it, vi } from "vitest";
import type { Checkout } from "@ave/contracts";
import { checkoutFile, readRange } from "../src/cut-media.js";

const size = 12 * 1024 ** 3 + 13;
const media = {
  item: 1, file: "shot.mp4", asset: "asset",
  source: { sha256: "d".repeat(64), bytes: String(size), mediaType: "video/mp4" },
};
const checkout = { project: "p", revision: "r", media: [media] } as Checkout;
const signal = new AbortController().signal;

it("supports sparse and tail reads in a large FilmCraft File without an eager media copy", async () => {
  const transfer = vi.fn(async (start: number, end: number) => new ArrayBuffer(end - start));
  const file = checkoutFile(media, transfer);
  expect(file).toBeInstanceOf(File);
  expect([file.size, file.name, file.type]).toEqual([size, media.file, "video/mp4"]);
  expect(transfer).not.toHaveBeenCalled();
  expect((await file.slice(size - 13, size).arrayBuffer()).byteLength).toBe(13);
  expect(transfer).toHaveBeenLastCalledWith(size - 13, size);
  expect((await file.slice(-10).arrayBuffer()).byteLength).toBe(10);
  expect(transfer).toHaveBeenLastCalledWith(size - 10, size);
  expect((await file.slice(size).arrayBuffer()).byteLength).toBe(0);
  await expect(file.arrayBuffer()).rejects.toThrow();
  await expect(file.slice(0, 2 ** 21).arrayBuffer()).rejects.toThrow();
  expect(transfer).toHaveBeenCalledTimes(2);
});

it("uses only checkout-relative indices and rejects overreads before making an IPC call", async () => {
  const fetchBytes = vi.fn(async () => new Response(null));
  for (const [index, start, end] of [[-1, 0, 10], [1, 1, 2], [0, 1, 2.5], [0, -1, 4],
    [0, 0, 0], [0, 4, 1], [0, size, size + 1], [0, 0, 1024 ** 2 + 1], [0, NaN, 9]]) {
    await expect(readRange(checkout, { index, start, end }, signal, fetchBytes)).rejects.toThrow();
  }
  expect(fetchBytes).not.toHaveBeenCalled();
});

it("accepts only the expected range of the right object", async () => {
  const range = { index: 0, start: size - 5, end: size };
  const span = "bytes " + (size - 5) + "-" + (size - 1) + "/" + size;
  const request = (length: number, contentRange = span, status = 206, hash = media.source.sha256) => vi.fn(async () =>
    new Response(new Uint8Array(length), { status, headers: {
      "content-range": contentRange, "content-length": String(length), etag: '"' + hash + '"',
    } }));
  for (const get of [request(5, span, 200), request(4), request(5, "bytes 0-4/" + size), request(5, span, 206, "e".repeat(64))]) {
    await expect(readRange(checkout, range, signal, get)).rejects.toThrow();
  }
  const get = request(5);
  expect((await readRange(checkout, range, signal, get)).byteLength).toBe(5);
  expect(get).toHaveBeenCalledWith({ kind: "source", project: "p", revision: "r", asset: "asset", rendition: "edit" },
    { signal, headers: { Range: "bytes=" + (size - 5) + "-" + (size - 1) } });
});
