// Relative names only. The host supplies directory access, never the renderer.
export const workspaceVideo = /\.(mp4|mov|mkv|m4v|webm|avi|mpg|mpeg|mts|mxf)$/i;
const media = /\.(mp3|flac|wav|ogg|m4a|aac|jpg|jpeg|png|heic|heif|avif|webp|bmp|tif|tiff|gif|srt|vtt)$/i;
type Entry = { name: string; isFile(): boolean; isDirectory(): boolean };

export async function workspaceFiles(entries: (relative: string) => Promise<Entry[]>) {
  const pending = [""], files: string[] = [];
  let incomplete = false;
  for (let i = 0; i < pending.length; i++) {
    const folder = pending[i]!;
    const children = await entries(folder).catch(() => { incomplete = true; return []; });
    for (const child of children) {
      const name = child.name;
      if (/^\.|[\\/:\x00-\x1f]/.test(name)) continue;
      const relative = folder + name;
      if (child.isDirectory() && !/^(node_modules|\.git|.*\.(app|photoslibrary|bundle))$/i.test(name)) {
        if (pending.length < 2000 && relative.length < 900) pending.push(relative + "/");
        else incomplete = true;
      } else if (child.isFile() && (workspaceVideo.test(name) || media.test(name))) {
        if (files.length >= 20000) return { files, incomplete: true };
        files.push(relative);
      }
    }
  }
  return { files, incomplete };
}
