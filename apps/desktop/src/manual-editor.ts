import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const manualEditorScheme = {
  scheme: "ave-editor",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};
const manualEditorUrl = "ave-editor://local/";
const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".wasm", "application/wasm"],
]);
const editorPolicy = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "connect-src 'self' blob:",
  "style-src 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

interface ManualEditorProtocol {
  handle(scheme: string, listener: (request: Request) => Response | Promise<Response>): void;
}

export function registerManualEditor(
  protocol: ManualEditorProtocol,
  localFetch: (url: string) => Promise<Response>,
  directory: string,
): string | undefined {
  const root = path.resolve(directory);
  if (!existsSync(path.join(root, "index.html"))) return undefined;

  protocol.handle(manualEditorScheme.scheme, async (request) => {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const url = new URL(request.url);
    if (url.host !== "local") return new Response(null, { status: 404 });
    let relative: string;
    try {
      relative = decodeURIComponent(url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    } catch {
      return new Response(null, { status: 400 });
    }
    const file = path.resolve(root, relative);
    const contentType = contentTypes.get(path.extname(file));
    const withinRoot = path.relative(root, file);
    if (!contentType || withinRoot === ".." || withinRoot.startsWith(`..${path.sep}`) || path.isAbsolute(withinRoot)) {
      return new Response(null, { status: 404 });
    }
    try {
      const source = await localFetch(pathToFileURL(file).href);
      if (!source.ok) return new Response(null, { status: 404 });
      return new Response(source.body, {
        headers: {
          "Content-Type": contentType,
          "Content-Security-Policy": editorPolicy,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  return manualEditorUrl;
}
