import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, link, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
  type Connection, type Progress, downloadNativeExport, uploadNativeMedia,
} from "@ave/client-sdk";
import {
  editorFailure, EditorError,
  type BlobRef, type NativeCreateFromMedia, type NativeProject,
} from "@ave/contracts/native";

type Report = (value: Progress | null) => void;

/** Main-process native file transfers. Host paths never enter the renderer. */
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

  createNative(
    client: Connection,
    settings: Omit<NativeCreateFromMedia, "assets">,
    paths: string[],
  ): Promise<NativeProject> {
    return this.uploadAssets(client, paths).then(assets =>
      client.call("native.project.createFromMedia", { ...settings, assets }));
  }

  uploadAssets(client: Connection, paths: string[]) {
    return this.transfer(async signal => {
      if (!paths.length) editorFailure("INVALID_ARGUMENT", "请至少选择一个媒体文件");
      const assets: NativeCreateFromMedia["assets"] = [];
      for (const path of paths) {
        const name = basename(path);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile()) editorFailure("INVALID_ARGUMENT", "仅支持导入普通媒体文件");
          const asset = await uploadNativeMedia(client, {
            name,
            bytes: info.size,
            async read(at, length) {
              const buffer = Buffer.allocUnsafe(length);
              const { bytesRead } = await file.read(buffer, 0, length, at);
              return buffer.subarray(0, bytesRead);
            },
          }, `asset-${assets.length + 1}`, {
            signal,
            progress: (bytes, total) => this.report({ name, bytes, total }),
          });
          assets.push({
            id: asset.id,
            sha256: asset.sha256,
            bytes: asset.bytes,
            mediaType: asset.mediaType,
          });
        } finally { await file.close(); }
      }
      return assets;
    });
  }

  saveNativeExport(
    client: Connection,
    target: { project: string; digest: string },
    path: string,
    expected: BlobRef,
    revision: string,
  ) {
    return this.transfer(async signal => {
      const name = basename(path);
      const extension = nativeExportExtension(expected.mediaType);
      if (extname(path).toLowerCase() !== extension) {
        editorFailure("INVALID_ARGUMENT", "请保留导出格式对应的扩展名");
      }
      this.report({ name, bytes: 0, total: Number(expected.bytes) });
      const temp = join(dirname(path), ".ave-" + randomUUID() + ".part");
      const file = await open(temp, "wx", 0o600);
      try {
        try {
          await downloadNativeExport(client, target, async data => file.writeFile(data), {
            signal, expected, revision,
            progress: (bytes, total) => this.report({ name, bytes, total }),
          });
          await file.sync();
        } finally { await file.close(); }
        if (signal.aborted) editorFailure("CANCELLED", "传输已取消");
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

export function nativeExportExtension(mediaType: string): string {
  const extension = {
    "video/mp4": ".mp4", "video/quicktime": ".mov", "video/x-matroska": ".mkv",
    "image/png": ".png", "audio/wav": ".wav", "audio/flac": ".flac",
  }[mediaType];
  if (!extension) editorFailure("CAPABILITY_UNAVAILABLE", "此导出类型没有受控保存路径");
  return extension;
}
