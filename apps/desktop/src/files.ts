import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, link, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { type Connection, type Progress, type Version, download, stageUpload, upload } from "@ave/client-sdk";
import { approvedDelivery, CutSaveSchema, editorFailure, EditorError, type Job, type Project, type Params } from "@ave/contracts";

export async function saveCut(client: Connection, params: Omit<Params<"cut.save">, "document">, bytes?: Uint8Array) {
  const value = CutSaveSchema.omit({ document: true }).parse(params);
  if (!bytes) return client.call("cut.save", value);
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 128 * 1024 * 1024)
    editorFailure("INVALID_ARGUMENT", "精剪工作副本无效或超过 128 MiB");
  const { project, version } = value;
  const document = await stageUpload(client, { project, version }, {
    name: "workspace.bin", bytes: bytes.length, async read(at, n) { return bytes.subarray(at, at + n); },
  }, { place: false });
  return client.call("cut.save", { ...value, document });
}

type Report = (value: Progress | null) => void;
export class Files {
  private task?: AbortController;
  constructor(private report: Report) {}
  cancel() { this.task?.abort(); }

  private async transfer<T>(run: (signal: AbortSignal) => Promise<T>) {
    if (this.task) editorFailure("WORKER_BUSY", "已有文件正在传输");
    const ctl = this.task = new AbortController();
    try { return await run(ctl.signal); }
    catch (error) {
      if (error instanceof EditorError) throw error;
      editorFailure("WORKER_FAILED", "无法读写文件，请检查目标位置和剩余空间");
    } finally { this.task = undefined; this.report(null); }
  }

  import(client: Connection, ref: Version, paths: string[]) {
    return this.transfer(async signal => {
      let result: Project | null = null;
      for (const path of paths) {
        const name = basename(path);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile()) editorFailure("INVALID_ARGUMENT", "仅支持导入普通媒体文件");
          result = await upload(client, ref, {
            name, bytes: stat.size,
            async read(at, length) {
              const buffer = Buffer.allocUnsafe(length);
              const { bytesRead } = await file.read(buffer, 0, length, at);
              return buffer.subarray(0, bytesRead);
            },
          }, { signal, progress: (bytes, total) => this.report({ name, bytes, total }) });
          ref = { project: result.id, version: result.version };
        } finally { await file.close(); }
      }
      return result;
    });
  }

  save(client: Connection, job: Job, path: string, part?: "captions") {
    return this.transfer(async signal => {
      const name = basename(path);
      const expected = approvedDelivery(job, part);
      if (extname(path).toLowerCase() !== filmExtension(job, part))
        editorFailure("INVALID_ARGUMENT", "请保留导出格式对应的扩展名");
      this.report({ name, bytes: 0, total: Number(expected.bytes) });
      if (signal.aborted) editorFailure("CANCELLED", "传输已取消");
      const temp = join(dirname(path), ".ave-" + randomUUID() + ".part");
      const file = await open(temp, "wx", 0o600);
      try {
        try {
          await download(client, { kind: "job", id: job.id, part }, async data => file.writeFile(data), {
            signal, expected, progress: (bytes, total) => this.report({ name, bytes, total }),
          });
          await file.sync();
        } finally { await file.close(); }
        if (signal.aborted) editorFailure("CANCELLED", "传输已取消");
        // Publish without replacing any existing original, even if selected in the OS overwrite prompt.
        try { await link(temp, path); }
        catch (error: any) {
          if (error?.code === "EEXIST") editorFailure("WORKFLOW_STATE", "同名文件已存在，请另选文件名");
          throw error;
        }
        return true;
      } finally { await unlink(temp).catch(() => {}); }
    });
  }
}

export function filmExtension(job: Job, part?: "captions") {
  const blob = approvedDelivery(job, part);
  if (part) return blob.mediaType === "text/vtt" ? ".vtt" : ".srt";
  if (job.input.kind === "document") return "." + job.result!.document!.format;
  if (job.input.kind !== "export") editorFailure("INVALID_ARGUMENT", "此任务没有成片");
  return { h264: ".mp4", hevc: ".mp4", prores: ".mov", wav: ".wav", flac: ".flac", png: ".png" }[job.input.options.format];
}
