import { Directory, File, FileMode, Paths } from "expo-file-system";
import { Asset, requestPermissionsAsync } from "expo-media-library";
import * as Picker from "expo-image-picker";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { randomUUID } from "expo-crypto";
import { versionOf, type Flow, type MediaSource } from "@ave/client-sdk";
import { approvedDelivery, documentTypes, EditorError, HashSchema, type BlobRef, type Job, type Project, type Target } from "@ave/contracts";
import type { Fleet } from "./fleet.js";

type Session = ReturnType<Fleet["session"]>;
const root = (host?: string) => new Directory(Paths.cache, "ave-verified-v2", ...(host === undefined ? [] : [HashSchema.parse(host)]));
const cleanName = (name: string) => name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim().slice(-180);

async function reading<T>(file: File, name: string, action: (source: MediaSource) => Promise<T>) {
  const handle = file.open(FileMode.ReadOnly);
  try {
    return await action({
      name, bytes: file.size,
      async read(at, n) {
        if (handle.offset !== at) handle.offset = at;
        return handle.readBytes(n);
      },
    });
  } finally { handle.close(); }
}

export async function mediaFromPhone(session: Session, p: Project, capture: boolean | "file", flow: Flow) {
  if (capture === "file") {
    const picker = await import("expo-document-picker");
    const result = await picker.getDocumentAsync({ type: ["video/*", "image/*", "audio/*"], copyToCacheDirectory: true });
    if (result.canceled) return;
    const file = new File(result.assets[0].uri);
    try {
      const next = await reading(file, cleanName(result.assets[0].name), source => session.upload(versionOf(p), source, flow));
      if (session.library.get().selected === p.id) session.library.adopt(next);
    } finally { if (file.exists && file.uri.startsWith(Paths.cache.uri)) file.delete(); }
    return;
  }
  if (capture && !(await Picker.requestCameraPermissionsAsync()).granted) throw new Error("请在系统设置允许使用相机");
  const options: Picker.ImagePickerOptions = {
    mediaTypes: ["images", "videos"], allowsEditing: false, quality: 1,
  };
  const result = capture ? await Picker.launchCameraAsync(options) : await Picker.launchImageLibraryAsync(options);
  if (result.canceled) return;
  const item = result.assets[0];
  const file = new File(item.uri);
  const name = cleanName(item.fileName || file.name || (item.type === "video" ? "手机补拍.mp4" : "手机图片.jpg"));
  const next = await reading(file, name, source => session.upload(versionOf(p), source, flow));
  if (session.library.get().selected === p.id) session.library.adopt(next);
}

export async function speech(session: Session, p: Project, uri: string, flow: Flow) {
  const recording = new File(uri);
  try {
    const result = await reading(recording, "voice.m4a", source => session.transcribe(versionOf(p), source, flow));
    const words = result.words.map(w => w.text).join(" ").replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, "").trim();
    if (!words) throw new Error("没有听清，请再说一遍");
    return words;
  } finally { if (recording.exists) recording.delete(); }
}

function extension(type: string) {
  switch (type) {
    case "image/jpeg": return ".jpg";
    case "image/png": return ".png";
    case "audio/mp4": return ".m4a";
    case "audio/flac": return ".flac";
    case "audio/wav": return ".wav";
    case "video/quicktime": return ".mov";
    case "video/mp4": return ".mp4";
    default: {
      const format = Object.entries(documentTypes).find(([, mime]) => type === mime)?.[0];
      if (!format || format === "fcproj") throw new Error("手机无法预览此格式");
      return "." + format;
    }
  }
}

async function matches(file: File, ref: BlobRef, signal?: AbortSignal) {
  if (!file.exists || file.size !== Number(ref.bytes)) return false;
  const hash = sha256.create();
  const handle = file.open(FileMode.ReadOnly);
  try {
    let remaining = file.size;
    while (remaining > 0) {
      if (signal?.aborted) throw new Error("已停止读取");
      const chunk = await handle.readBytes(Math.min(256 * 1024, remaining));
      if (!chunk.length) return false;
      remaining -= chunk.length;
      hash.update(chunk);
    }
    return bytesToHex(hash.digest()) === ref.sha256;
  } finally { handle.close(); }
}

const writing = new Set<string>();

export async function fetchMedia(session: Session, target: Target, ref: BlobRef, flow: Flow) {
  const dir = root(session.row().key);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const hash = HashSchema.parse(ref.sha256);
  const file = new File(dir, hash + extension(ref.mediaType));
  const partial = new File(dir, hash + ".part");
  const key = partial.uri;
  if (writing.has(key)) throw new Error("文件仍在传输中");
  writing.add(key);
  let keep = false;
  try {
    if (await matches(file, ref, flow.signal)) return file;
    if (file.exists) file.delete();
    const total = Number(ref.bytes);
    if (partial.exists && partial.size >= total) partial.delete();
    const bytes = partial.exists ? partial.size : 0;
    if (total - bytes > Paths.availableDiskSpace) throw new Error("手机可用空间不足");
    if (!partial.exists) partial.create();
    const handle = partial.open(FileMode.ReadWrite);
    try {
      // The SDK reads the prefix sequentially, leaving this handle ready to append.
      await session.download(target, data => handle.writeBytes(data), {
        ...flow, expected: ref, partial: bytes ? { bytes, read: (at, n) => {
          if (handle.offset !== at) handle.offset = at;
          return handle.readBytes(n);
        } } : undefined,
      });
    } finally { handle.close(); }
    if (!await matches(partial, ref, flow.signal)) throw new Error("本地文件校验失败");
    await partial.move(file, { overwrite: false });
    return file;
  } catch (error) {
    keep = !flow.signal?.aborted && error instanceof EditorError && error.code === "UPSTREAM_UNAVAILABLE";
    if (keep) throw new EditorError("UPSTREAM_UNAVAILABLE", "连接中断，重连后再次下载可续传", true);
    throw error;
  } finally {
    writing.delete(key);
    // File.move updates the File instance's URI.
    if (!keep && partial.uri.endsWith(".part") && partial.exists) partial.delete();
  }
}

async function copyDelivery(file: File, destination: File, ref: BlobRef, signal?: AbortSignal) {
  try {
    const output = destination.open(FileMode.WriteOnly);
    try {
      await reading(file, file.name, async source => {
        for (let offset = 0; offset < source.bytes;) {
          if (signal?.aborted) throw new Error("已停止保存");
          const bytes = await source.read(offset, Math.min(256 * 1024, source.bytes - offset));
          if (!bytes.length) throw new Error("未能读取全部成片");
          await output.writeBytes(bytes);
          offset += bytes.length;
        }
      });
    } finally { output.close(); }
    if (!await matches(destination, ref, signal)) throw new Error("保存后的文件校验失败");
  } catch (error) {
    if (destination.exists) destination.delete();
    throw error;
  }
}

export async function saveDelivery(session: Session, job: Job, flow: Flow, to: "album" | "file" | "captions" | "share") {
  const { role, connected } = session.row();
  if (role !== "operator" || !connected) throw new Error("请使用已连接的操作员设备");
  const part = to === "captions" ? "captions" : undefined;
  const blob = approvedDelivery(job, part);
  if (job.input.kind === "document") {
    if (job.input.command.id === "file.exportSelectionProject") throw new Error("仅工作站可下载工程副本");
    if (to !== "file") throw new Error("请将文件保存到文件夹");
  } else if (!part) {
    const qa = job.result?.qa;
    const video = qa?.video && ["video/mp4", "video/quicktime"].includes(blob.mediaType);
    const still = qa?.still && blob.mediaType === "image/png" && job.input.kind === "export" && job.input.options.format === "png";
    const audio = qa?.audio && !qa.video && ["audio/wav", "audio/flac"].includes(blob.mediaType);
    if (!still && !video && !(audio && to === "file")) throw new Error("音频成片请保存到文件夹");
  }
  if (to === "album" && !(await requestPermissionsAsync(true)).granted) throw new Error("请在系统设置允许写入相册");
  const file = await fetchMedia(session, { kind: "job", id: job.id, part }, blob, flow);
  if (flow.signal?.aborted || !session.row().connected) throw new Error("已停止保存");
  if (to === "share") {
    const sharing = await import("expo-sharing");
    await sharing.shareAsync(file.uri, { mimeType: blob.mediaType, dialogTitle: "分享成片" });
    return "已打开分享菜单";
  }
  if (to === "album") {
    await Asset.create(file.uri);
    return "已校验并保存到相册";
  }
  const folder = await Directory.pickDirectoryAsync();
  if (flow.signal?.aborted || !session.row().connected) throw new Error("已停止保存");
  const name = "AVE-v" + job.version + "-" + randomUUID().slice(0, 8) + extension(blob.mediaType);
  const destination = folder.createFile(name, blob.mediaType);
  await copyDelivery(file, destination, blob, flow.signal);
  return "已保存并校验 · " + destination.name;
}

export function clearMedia(host?: string) {
  const directory = root(host);
  if (directory.exists) directory.delete();
}
