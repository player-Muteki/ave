import { constants } from "node:fs";
import { open, readFile, readdir, realpath, stat, link, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { approvedDelivery, editorFailure, IdSchema, workspaceVideo, MediaNameSchema, workspaceFiles, type BlobRef, type Job } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { mediaType } from "./media.js";

const denied = () => editorFailure("PERMISSION_DENIED", "工作区文件不可用，请刷新列表或检查项目的文件夹授权");
type Root = { path: string; identity: string; label: string };
const identity = async (path: string) => {
  const dir = await stat(path, { bigint: true });
  if (!dir.isDirectory()) return denied();
  return dir.dev + ":" + dir.ino;
};

// The desktop picker is the grant authority. A turn can lose a grant but cannot gain
// another folder halfway through a tool call or while waiting on export approval.
export class LocalWorkspace {
  private snapshots = new Map<string, { fingerprint: string; source: BlobRef }>();
  private constructor(private config: string, private grant: string, private roots: Root[],
    private cas: ContentAddressedStore) {}

  static async open(home: string, project: string, cas: ContentAddressedStore) {
    const config = join(home, "desktop", "sources-" + IdSchema.parse(project) + ".json");
    const grant = await readFile(config, "utf8").catch(() => "");
    if (!grant) return;
    let folders: unknown;
    try { folders = JSON.parse(grant).folders; } catch { return; }
    if (!Array.isArray(folders) || !folders.length) return;
    const roots: Root[] = [];
    for (const folder of folders) {
      if (typeof folder !== "string" || !isAbsolute(folder)) return;
      const path = await realpath(folder).catch(() => "");
      const key = path && path !== home && !path.startsWith(home + sep) ? await identity(path).catch(() => "") : "";
      roots.push({ path, identity: key, label: basename(folder) });
    }
    return new LocalWorkspace(config, grant, roots, cas);
  }

  labels() {
    return this.roots.map(({label, identity}, i) => ({ id: "W" + (i+1), name: label, available: !!identity }));
  }

  private async check(root: Root) {
    if (!root.identity || await readFile(this.config, "utf8").catch(() => "") !== this.grant ||
        await realpath(root.path).catch(() => "") !== root.path ||
        await identity(root.path).catch(() => "") !== root.identity) return denied();
  }

  private async scan(root: Root) {
    await this.check(root);
    return workspaceFiles(async folder => {
      const dir = resolve(root.path, folder);
      if (await realpath(dir) !== dir) return [];
      return readdir(dir, { withFileTypes: true });
    });
  }

  async list(offset = 0) {
    const files: string[] = [];
    let incomplete = false;
    for (const [i,root] of this.roots.entries()) {
      if (!root.identity) { incomplete = true; continue; }
      const page = await this.scan(root);
      incomplete ||= page.incomplete;
      for (const file of page.files) files.push("W" + (i+1) + "/" + file);
    }
    files.sort();
    return { folders: this.labels(), files: files.slice(offset, offset+80), incomplete,
      total: files.length, next: offset+80 < files.length ? offset+80 : null };
  }

  async *videos() {
    for (const [i, root] of this.roots.entries()) {
      const page = await this.scan(root).catch(() => undefined);
      if (!page || page.incomplete) yield null;
      for (const relative of page?.files ?? []) {
        if (!workspaceVideo.test(relative)) continue;
        const file = await stat(join(root.path, relative), { bigint: true }).catch(() => undefined);
        if (!file?.isFile()) { yield null; continue; }
        const fingerprint = [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(":");
        const key = "W" + (i + 1) + "/" + relative;
        yield { fingerprint, read: () => this.readSource(key, root, relative) };
      }
    }
  }

  async source(key: string) {
    const match = /^W([1-9]\d*)\/(.+)$/.exec(key);
    const root = match && this.roots[Number(match[1])-1];
    if (!root || !match) return denied();
    const relative = match[2]!;
    if (!(await this.scan(root)).files.includes(relative)) return denied();
    return this.readSource(key, root, relative);
  }

  private async readSource(key: string, root: Root, relative: string) {
    const path = join(root.path, relative);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(denied);
    try {
      const before = await file.stat({ bigint: true });
      const current = await stat(path, { bigint: true }).catch(denied);
      if (!before.isFile() || current.ino !== before.ino || current.dev !== before.dev ||
          await realpath(path).catch(denied) !== path) return denied();
      await this.check(root);
      const name = basename(path);
      const fingerprint = [before.dev, before.ino, before.size, before.ctimeNs, before.mtimeNs].join(":");
      const cached = this.snapshots.get(key);
      if (cached?.fingerprint === fingerprint) return { name, source: cached.source };
      const source = await this.cas.importFile(file, mediaType(name)).catch(denied);
      const after = await file.stat({ bigint: true });
      if (after.size !== before.size || after.ctimeNs !== before.ctimeNs) return denied();
      this.snapshots.set(key, { fingerprint, source });
      await this.check(root);
      return { name, source };
    } finally { await file.close(); }
  }

  async captions(source: BlobRef, offset: number) {
    if (!["application/x-subrip", "text/vtt"].includes(source.mediaType) || Number(source.bytes) > 8 * 1024 ** 2)
      editorFailure("INVALID_ARGUMENT", "请选择 8 MiB 以内的 SRT 或 VTT 文件");
    const text = await readFile(this.cas.pathFor(source), "utf8");
    return { text: text.slice(offset, offset+12000), next: offset+12000 < text.length ? offset+12000 : null };
  }

  writeText(name: string, content: string) {
    if (!/\.(srt|vtt|txt)$/i.test(name)) editorFailure("INVALID_ARGUMENT", "仅支持字幕和文本");
    return this.publish(name, Buffer.from(content));
  }

  private async publish(name: string, content: string | Buffer) {
    const root = this.roots[0]!;
    await this.check(root);
    if (!MediaNameSchema.safeParse(name).success || name.startsWith(".")) return denied();
    const temp = join(root.path, ".ave-" + randomUUID() + ".part");
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        if (typeof content === "string") {
          const input = await open(content, "r");
          try {
            for await (const part of input.createReadStream({ autoClose: false })) await file.writeFile(part);
          } finally { await input.close(); }
        } else await file.writeFile(content);
        await file.sync();
      } finally { await file.close(); }
      await this.check(root);
      await link(temp, join(root.path, name));
      return "W1/" + name;
    } finally { await unlink(temp).catch(() => {}); }
  }

  async save(job: Job) {
    const name = "AVE-v" + job.version + "-" + job.id.slice(0,8);
    const generated = job.input.kind === "worker" && job.status === "succeeded" && job.result?.worker && job.result.qa;
    const blob = generated ? job.result!.blob : approvedDelivery(job);
    const ext = job.input.kind === "export" ? { h264:"mp4", hevc:"mp4", prores:"mov", wav:"wav", flac:"flac", png:"png" }[job.input.options.format]
      : generated ? (generated.video ? "mov" : "wav") : undefined;
    if (!ext || !await this.cas.verifyBlob(blob)) return denied();
    return this.publish(name + "." + ext, this.cas.pathFor(blob));
  }
}
