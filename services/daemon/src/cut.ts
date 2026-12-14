import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { assetItems, bindAssets, parseDocument } from "./document.js";
import { CheckoutSchema, CursorSchema, editorFailure, type Asset, type Checkout, type Cursor,
  type Project, type Revision, type Timeline } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { NativeEditor } from "./native.js";
import type { FilmCraft } from "./filmcraft.js";
import { runFilmCraft } from "./process.js";

export { maxDocument } from "./document.js";
type Session = { checkout: Checkout; dir: string; native?: NativeEditor };

const refuse = () => editorFailure("PERMISSION_DENIED", "精剪副本含有未经授权的文件引用，请从审片页导入素材");

export function validCursor(value: Cursor, timeline: Timeline): Cursor {
  const ids = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
  const cursor = CursorSchema.parse(value);
  return { frame: Math.min(cursor.frame, timeline.frames), selection: [...new Set(cursor.selection.filter(id => ids.has(id)))] };
}

async function validate(bytes: Uint8Array, session: Session, assets: Asset[]) {
  const { raw, project } = parseDocument(bytes);
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const files = new Map(session.checkout.media.map(entry => [entry.file, entry.asset]));
  const allowed = new Set<string>();
  const retained = bindAssets(project, assets, (path, fallback) => {
    const name = path.split("/").at(-1)!;
    const assetId = files.get(name);
    if (!assetId || (path !== "../files/" + name && path !== "/files/" + name)) return refuse();
    if (fallback && (session.checkout.mode !== "native" || fallback !== join(session.dir, "files", name)))
      return refuse();
    allowed.add(path);
    if (fallback) allowed.add(fallback);
    return byId.get(assetId);
  });
  for (const path of allowed) {
    // A web VFS key must not resolve to an actual host file during the import.
    if (!path.startsWith("/files/")) continue;
    const exists = await lstat(path).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT");
    if (exists) return refuse();
  }

  function inspect(value: unknown, depth: number): void {
    if (depth > 100) return refuse();
    if (value === null || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) return refuse();
      if (/(?:^|_)(?:path|file|url|folder|directory|destination|output_path|source_path)$/i.test(key) &&
          typeof nested === "string" && nested !== "" && !allowed.has(nested)) return refuse();
      inspect(nested, depth + 1);
    }
  }
  inspect(raw, 0);
  return retained;
}

export class CutRoom {
  private readonly rooms = new Map<string, Session>();
  constructor(private readonly film: FilmCraft, private readonly cas: ContentAddressedStore) {}

  current() { return Array.from(this.rooms.values()).at(-1)?.checkout ?? null; }

  private cleanup(mode: Checkout["mode"], dir: string) {
    return mode === "web" ? this.film.staging.release(dir) : rm(dir, { recursive: true, force: true });
  }

  guard(project: string) {
    if (this.rooms.has(project)) editorFailure("WORKER_BUSY", "正在精剪，请先保存并退出精剪");
  }

  get(project: string, id: string) {
    const room = this.rooms.get(project);
    if (!room || room.checkout.id !== id) editorFailure("REVISION_CONFLICT", "此精剪会话已关闭");
    return room;
  }

  blob(id: string) {
    const room = [...this.rooms.values()].find(r => r.checkout.id === id);
    if (!room) editorFailure("NOT_FOUND", "精剪会话不存在");
    return room.checkout.blob;
  }
  document(id: string) { return this.cas.pathFor(this.blob(id)); }

  async open(p: Project, parent: Revision, mode: Checkout["mode"], cursor?: Cursor) {
    this.guard(p.id);
    const dir = mode === "web" ? await this.film.staging.create("checkout") : await mkdtemp(join(this.film.root, "cut-"));
    try {
      const cwd = join(dir, "projects");
      const files = join(dir, "files");
      await mkdir(cwd, { mode: 0o700 });
      await mkdir(files, { mode: 0o700 });
      const original = await this.film.verified(p.id, parent);
      const media: Checkout["media"] = [];
      const commands = [];
      for (const asset of parent.assets) {
        const file = asset.id + extname(this.film.assetPath(p.id, asset));
        const local = join(files, file);
        const source = asset.editSource ?? asset.source;
        const path = this.cas.pathFor(source);
        if (mode === "web") await link(path, local);
        else await copyFile(path, local, constants.COPYFILE_FICLONE);
        media.push({ item: asset.item, aliases: asset.aliases, asset: asset.id, file, source });
        for (const item of assetItems(asset)) commands.push({ id: "media.relink", params: {
          item, path: "../files/" + file, relinkOthers: false, force: true,
        } });
      }
      const position = validCursor(cursor ?? p.cursor, p.timeline);
      commands.push({ id: "playhead.set", params: { frame: position.frame } });
      const document = join(cwd, "project.fcproj");
      const output = await runFilmCraft([
        "--compact", "--data-dir", join(cwd, "settings"), "--project", original, "--save-as", document, "run", "-",
      ], { cwd, inputs: [this.film.mediaRoot(p.id), files], input: commands.map(c => JSON.stringify(c)).join("\n") + "\n" });
      const replies = output.toString().trim().split("\n").map(line => JSON.parse(line));
      if (replies.length !== commands.length || replies.some(r => !r.ok)) editorFailure("WORKER_FAILED", "精剪素材重连失败");
      const blob = await this.cas.importFile(document, "application/x-filmcraft-project");
      const checkout = CheckoutSchema.parse({
        id: randomUUID(), mode, project: p.id, version: p.version, revision: p.revision, cursor: position, media, blob,
      });
      const session: Session = { checkout, dir };
      await validate(await readFile(document), session, parent.assets);
      if (mode === "native") session.native = await NativeEditor.launch(dir, document, checkout);
      this.rooms.set(p.id, session);
      return checkout;
    } catch (e) {
      await this.cleanup(mode, dir);
      throw e;
    }
  }

  async apply(room: Session, parent: Revision, bytes: Uint8Array, keep: boolean) {
    const assets = await validate(bytes, room, parent.assets);
    const input = join(room.dir, "projects", randomUUID() + ".fcproj");
    await writeFile(input, bytes, { flag: "wx", mode: 0o400 });
    try {
      // Retain the portable document with virtual paths. The canonical revision
      // is relinked to host paths and must never be sent to the renderer.
      const blob = keep && !room.native ? await this.cas.importFile(input, "application/x-filmcraft-project") : undefined;
      const revision = await this.film.resume(room.checkout.project, parent, input, assets);
      return { revision, blob };
    } finally { await rm(input, { force: true }); }
  }

  async discard(project: string, id: string) {
    const room = this.get(project, id);
    this.rooms.delete(project);
    await room.native?.close();
    await this.cleanup(room.checkout.mode, room.dir);
  }

  async close() {
    for (const [project, room] of this.rooms) await this.discard(project, room.checkout.id);
  }
}
