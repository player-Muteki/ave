import { ticksPerSecond, type Checkout, type Rate } from "@ave/contracts";
import { toFrame } from "@ave/client-sdk";
import { checkoutFile } from "./cut-media.js";

// This bundle runs only on ave://cut. No Electron preload or owner client here.
interface FilmCraft {
  execute<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  importFiles(files: File[]): Promise<{ paths: string[]; errors: string[] }>;
  openProject(file: File): Promise<unknown>;
  readFile(path: string): Promise<Uint8Array>;
}
interface Info { path: string; revision: number; dirty: boolean }
interface Sequence { playhead?: number; selection: number[]; settings: { frame_rate: Rate } }

const canvas = document.getElementById("filmcraft_canvas") as HTMLCanvasElement;
const target = "ave://studio";
const send = (name: string, detail: Record<string, unknown> = {}, transfer: Transferable[] = []) =>
  parent.postMessage({ name, ...detail }, target, transfer);
const api = () => (window as unknown as { filmcraft: FilmCraft }).filmcraft;
let published: number | undefined;
let saving = false;
let ready = false;

function read(index: number, start: number, end: number) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timeout = setTimeout(() => { port1.close(); reject(new Error("素材读取超时")); }, 30_000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      port1.close();
      if (data instanceof ArrayBuffer && data.byteLength === end - start) resolve(data);
      else reject(new Error("未能读取原片区间"));
    };
    send("read", { index, start, end }, [port2]);
  });
}

async function load(checkout: Checkout, project: Blob) {
  const engine = api();
  const source = checkout.media.map((m, i) => checkoutFile(m, (start, end) => read(i, start, end)));
  const mounted = source.length ? await engine.importFiles(source) : { paths: [], errors: [] };
  if (mounted.errors.length || mounted.paths.length !== source.length)
    throw new Error("素材挂载失败，请使用原生精剪或检查媒体格式");
  await engine.openProject(new File([project], "project.fcproj"));
  for (const [i, media] of checkout.media.entries()) {
    for (const item of [media.item, ...media.aliases ?? []]) {
      await engine.execute("media.relink", { item, path: mounted.paths[i], relinkOthers: false, force: true });
    }
  }
  await engine.execute("playhead.set", { frame: checkout.cursor.frame });
  if (checkout.cursor.selection.length) await engine.execute("timeline.select", {
    clips: checkout.cursor.selection, linked: false, toggle: false, add: false,
  });
  const info = await engine.execute<Info>("project.inspect", {});
  published = info.revision;
  ready = true;
  send("mounted");
}

async function save() {
  const engine = api();
  saving = true;
  try {
    await engine.request("ui.playback", { action: "stop" });
    const sequence = await engine.execute<Sequence>("sequence.inspect", {});
    const info = await engine.execute<Info>("project.inspect", {});
    if (!info.path?.startsWith("/projects/")) throw new Error("请保留由 AVE 打开的工作副本");
    const frame = toFrame((sequence.playhead ?? 0) / ticksPerSecond, sequence.settings.frame_rate);
    const cursor = { frame, selection: sequence.selection ?? [] };
    if (info.revision === published) { send("snapshot", { cursor, revision: published }); return; }
    await engine.execute("file.save", {});
    const bytes = new Uint8Array(await engine.readFile(info.path));
    send("snapshot", { cursor, revision: info.revision, bytes }, [bytes.buffer]);
  } finally { saving = false; }
}

addEventListener("message", event => {
  if (event.origin !== target || event.source !== parent) return;
  const { name, checkout, project, revision } = event.data;
  if (name === "mount" && !ready) void load(checkout, project).catch(error => fail("mount", error));
  if (name === "save" && ready && !saving) void save().catch(error => fail("save", error));
  if (name === "published") published = revision;
  if (name === "pause" && ready) void api().request("ui.playback", { action: "stop" });
});
addEventListener("keydown", event => {
  if (event.ctrlKey || event.metaKey) {
    if (event.key.toLowerCase() === "s") {
      event.preventDefault(); event.stopImmediatePropagation(); send("save-request");
    }
    if (event.key === "Enter" || ["1", "2"].includes(event.key)) {
      event.preventDefault(); event.stopImmediatePropagation(); send("shortcut", { key: event.key });
    }
  }
}, true);
for (const type of ["dragover", "drop"]) addEventListener(type, event => {
  event.preventDefault(); event.stopImmediatePropagation();
  if (type === "drop") send("import-request");
}, true);
canvas.addEventListener("filmcraft:save", event => {
  const { name } = (event as CustomEvent).detail;
  if (ready && !saving) send(/\.fcproj$/i.test(name) ? "save-request" : "export-request");
});
canvas.addEventListener("filmcraft:dirty", event => {
  if (ready && !saving && (event as CustomEvent).detail.dirty) send("changed");
});
function fail(phase: string, error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  send("failed", { phase, message: detail.slice(0, 220) });
}
addEventListener("error", e => {
  if (e.error instanceof WebAssembly.RuntimeError) fail("runtime", e.error);
});

async function start() {
  // ?fresh suppresses restore only. Disable FilmCraft's second copy of source
  // media and snapshots in OPFS for this isolated checkout before WASM starts.
  Object.defineProperty(navigator, "storage", { value: undefined });
  let active = false;
  canvas.addEventListener("filmcraft:ready", () => { active = true; });
  const mod = await import("./filmcraft_web.js");
  await mod.default({ module_or_path: new URL("filmcraft_web_bg.wasm", location.href) });
  await mod.start(canvas.id);
  if (!active || !api()) throw new Error("FilmCraft 宿主接口未就绪");
  send("ready");
}

void start().catch(error => {
  if (!location.search.includes("webgl") && /wgpu|webgpu|requestAdapter|GPUDevice|surface/i.test(String(error)))
    location.replace("cut.html?fresh&empty&webgl");
  else fail("start", error);
});
