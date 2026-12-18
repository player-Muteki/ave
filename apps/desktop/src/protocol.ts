import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { type Connection, readChunk } from "@ave/client-sdk";
import { TargetSchema } from "@ave/contracts";

export const entry = "ave://studio/index.html";
const MIME: Record<string, string> = {
  ".html": "text/html;charset=utf-8", ".js": "text/javascript;charset=utf-8",
  ".css": "text/css;charset=utf-8", ".ttf": "font/ttf",
  ".json":"application/json", ".onnx":"application/octet-stream", ".mjs":"text/javascript",
  ".png": "image/png", ".wasm": "application/wasm",
};
const common = "default-src 'none'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; " +
  "style-src 'self' 'unsafe-inline'; font-src 'self'; form-action 'none'; base-uri 'none'; ";
const studio = common + "script-src 'self' 'wasm-unsafe-eval'; frame-src 'none'; frame-ancestors 'none'";

export function loginDestination(raw: string) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.host === "auth.openai.com" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function route(url: string) {
  const u = new URL(url);
  if (u.protocol !== "ave:" || u.username || u.password || u.port) return null;
  const file = u.pathname.slice(1);
  const speech = /^speech\/(?:transformers\.min\.js|ort-wasm-simd-threaded\.jsep\.(?:wasm|mjs)|models\/Xenova\/whisper-tiny\/(?:(?:config|generation_config|preprocessor_config|tokenizer|tokenizer_config)\.json|onnx\/(?:encoder_model|decoder_model_merged)_quantized\.onnx))$/;
  if (u.host === "studio" && (speech.test(file) || /^(?:index\.html|app\.(?:js|css)|fonts\/[\w-]+\.ttf)$/.test(file)))
    return { root: "web", file, policy: studio };
  return null;
}

const failure = (status: number) => new Response(null, { status });
export async function handle(
  request: Request, web: string, client: () => Connection, home?: string,
) {
  if (!["GET", "HEAD"].includes(request.method)) return failure(405);
  try {
    if (request.url.startsWith("ave://studio/media/")) return await serveMedia(request, client());
    const path = route(request.url);
    if (!path) return failure(404);
    const model = path.file.startsWith("speech/models/");
    if (model && !home) return failure(404);
    const bytes = await readFile(model ? join(home!, path.file) : join(web, path.file));
    return new Response(request.method === "HEAD" ? null : bytes, {
      headers: {
        "Content-Type": MIME[extname(path.file)], "Content-Length": String(bytes.length),
        "Content-Security-Policy": path.policy, "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      },
    });
  } catch { return failure(404); }
}

function interval(range: string | null, size: number) {
  if (!range) return [0, size];
  const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const left = Number(parts[1]), right = Number(parts[2]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  const start = parts[1] ? left : Math.max(0, size - right);
  const end = parts[1] && parts[2] ? Math.min(size, right + 1) : size;
  return start < end ? [start, end] : null;
}

export async function serveMedia(request: Request, client: Connection) {
  const encoded = new URL(request.url).pathname.slice("/media/".length);
  const target = TargetSchema.parse(JSON.parse(decodeURIComponent(encoded)));
  const range = request.headers.get("range");
  const head = request.method === "HEAD";
  const limit = 256 * 1024;
  const first = await readChunk(client, { target, offset: 0, length: range || head ? 1 : limit });
  const { blob } = first;
  const size = Number(blob.bytes);
  const span = interval(range, size);
  if (!span) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  const [start, end] = span;
  const type = /^(?:(?:audio|video)\/[\w.+-]+|image\/(?:jpeg|png|webp|avif|gif))$/i.test(blob.mediaType)
    ? blob.mediaType : "application/octet-stream";
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes", "Content-Type": type, "Content-Length": String(end - start),
    "ETag": '"' + blob.sha256 + '"',
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (range) headers["Content-Range"] = "bytes " + start + "-" + (end - 1) + "/" + size;
  let offset = start;
  let stopped = false;
  const stream = head ? null : new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (stopped || request.signal.aborted) return controller.close();
      const { body } = !range && !offset ? first : await readChunk(client,
        { target, offset, length: Math.min(limit, end - offset) }, blob);
      if (stopped) return;
      if (!body.length) return controller.error(new Error("素材传输中断"));
      controller.enqueue(body);
      offset += body.length;
      if (offset >= end) controller.close();
    },
    cancel() { stopped = true; },
  });
  return new Response(stream, { status: range ? 206 : 200, headers });
}
