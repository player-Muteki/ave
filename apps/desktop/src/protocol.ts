import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { type Connection, readNativePreviewChunk } from "@ave/client-sdk";
import { NativePreviewDownloadSchema } from "@ave/contracts/native";

export const entry = "ave://studio/index.html";
const MIME: Record<string, string> = {
  ".html": "text/html;charset=utf-8", ".js": "text/javascript;charset=utf-8",
  ".css": "text/css;charset=utf-8", ".ttf": "font/ttf",
  ".json": "application/json", ".png": "image/png", ".wasm": "application/wasm",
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
  if (u.host === "studio" && /^(?:index\.html|app\.(?:js|css)|fonts\/[\w-]+\.ttf)$/.test(file)) {
    return { root: "web", file, policy: studio };
  }
  return null;
}

const failure = (status: number) => new Response(null, { status });
export async function handle(request: Request, web: string, client: () => Connection, home?: string) {
  if (!["GET", "HEAD"].includes(request.method)) return failure(405);
  try {
    if (home && request.url.startsWith("ave://studio/source/")) return await source(request,client(),home);
    if (request.url.startsWith("ave://studio/native-preview/")) {
      return await serveNativePreview(request, client());
    }
    const path = route(request.url);
    if (!path) return failure(404);
    const bytes = await readFile(join(web, path.file));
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

/** Stream a temporary native preview without sending bytes through IPC. */
export async function serveNativePreview(request: Request, client: Connection) {
  const encoded = new URL(request.url).pathname.slice("/native-preview/".length);
  const parsed = NativePreviewDownloadSchema.parse({
    ...JSON.parse(decodeURIComponent(encoded)), offset: 0, length: 1,
  });
  const target = { project: parsed.project, id: parsed.id };
  const range = request.headers.get("range");
  const head = request.method === "HEAD";
  const limit = 256 * 1024;
  const first = await readNativePreviewChunk(client, {
    ...target, offset: 0, length: range || head ? 1 : limit,
  });
  const { blob, revision } = first;
  const size = Number(blob.bytes);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid preview size");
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
      const chunk = !range && !offset ? first : await readNativePreviewChunk(client, {
        ...target, offset, length: Math.min(limit, end - offset),
      }, { expected: blob, revision });
      if (stopped) return;
      if (!chunk.body.length) return controller.error(new Error("预览传输中断"));
      controller.enqueue(chunk.body);
      offset += chunk.body.length;
      if (offset >= end) controller.close();
    },
    cancel() { stopped = true; },
  });
  return new Response(stream, { status: range ? 206 : 200, headers });
}

// Only stream media bound to this revision. The page never supplies a path.
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { Readable } from "node:stream";
async function source(request: Request, client: Connection, home:string) {
  const [, , project, revision, asset] = new URL(request.url).pathname.split("/");
  if(!project || !revision || !asset) return failure(400);
  const snapshot=JSON.parse(await client.call("native.project.snapshot",{project,revision}));
  const item=snapshot.assets.find((a:{id:string})=>a.id===decodeURIComponent(asset));
  if(!item?.videoTimeBase || !/^[a-f0-9]{64}$/.test(item.sha256)) return failure(404);
  const hash:string=item.sha256;
  const file=await open(join(home,"cas","objects",hash.slice(0,2),hash.slice(2)+".blob"),
    constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let streaming=false;
  try {
    const info=await file.stat();
    if(!info.isFile())return failure(404);
    const range=request.headers.get("Range");
    const span=interval(range,info.size);
    if(!span)return failure(416);
    const [start,end]=span;
    const headers:Record<string,string>={"Content-Type":"video/mp4","X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":"default-src 'none'; sandbox","Accept-Ranges":"bytes","Content-Length":String(end-start)};
    if(range)headers["Content-Range"]="bytes "+start+"-"+(end-1)+"/"+info.size;
    const body=request.method==="HEAD"?null:Readable.toWeb(file.createReadStream({start,end:end-1})) as ReadableStream<Uint8Array>;
    streaming=!!body;
    return new Response(body,{headers,status:range?206:200});
  } finally { if(!streaming)await file.close(); }
}
