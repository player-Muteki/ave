import { Directory, File, FileMode, Paths } from "expo-file-system";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { HashSchema } from "@ave/contracts/native";
import type { NativeExportDestination, NativeExportWriter } from "./fleet.js";

const root = (host: string) => new Directory(Paths.cache, "ave-native-export", HashSchema.parse(host));

function extension(type: string) {
  const extensions: Record<string, string> = {
    "image/png": ".png", "audio/flac": ".flac", "audio/wav": ".wav",
    "video/quicktime": ".mov", "video/mp4": ".mp4", "video/x-matroska": ".mkv",
  };
  const result = extensions[type];
  if (!result) throw new Error("手机无法保存此导出格式");
  return result;
}

async function digest(file: File): Promise<string> {
  const hash = sha256.create();
  const reading = file.open(FileMode.ReadOnly);
  try {
    let remaining = file.size;
    while (remaining > 0) {
      const chunk = await reading.readBytes(Math.min(256 * 1024, remaining));
      if (!chunk.length) throw new Error("本地文件校验失败");
      remaining -= chunk.length;
      hash.update(chunk);
    }
  } finally { reading.close(); }
  return bytesToHex(hash.digest());
}

/** Controlled native-export downloads, staged and verified before publication. */
export function nativeExportDestination(host: string): NativeExportDestination {
  return {
    open({ digest: approval }) {
      const dir = root(host);
      const safe = HashSchema.parse(approval);
      const partial = new File(dir, safe + ".part");
      if (partial.exists) partial.delete();
      let handle: ReturnType<File["open"]> | undefined;
      let written = 0;
      const writer: NativeExportWriter = {
        async write(chunk) {
          if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
          if (!partial.exists) partial.create();
          handle ??= partial.open(FileMode.ReadWrite);
          await handle.writeBytes(chunk);
          written += chunk.byteLength;
        },
        async commit(delivery) {
          handle?.close();
          handle = undefined;
          const expected = delivery.blob;
          if (written !== Number(expected.bytes) || await digest(partial) !== expected.sha256) {
            throw new Error("本地文件校验失败");
          }
          const file = new File(dir, safe + extension(expected.mediaType));
          if (file.exists) {
            if (file.size === written && await digest(file) === expected.sha256) {
              partial.delete();
              return "已校验 · " + file.name;
            }
            throw new Error("同名文件已存在，未覆盖");
          }
          await partial.move(file, { overwrite: false });
          return "已校验并保存 · " + file.name;
        },
        async abort() {
          handle?.close();
          handle = undefined;
          if (partial.exists) partial.delete();
        },
      };
      return writer;
    },
  };
}

export function clearMedia(host?: string) {
  const directory = host === undefined
    ? new Directory(Paths.cache, "ave-native-export")
    : root(host);
  if (directory.exists) directory.delete();
}
