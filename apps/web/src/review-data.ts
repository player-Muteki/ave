import { isStill, type Project } from "@ave/contracts";
import { versionOf, type LibraryState } from "@ave/client-sdk";
import { library } from "./library.js";
import { sidebarRows } from "./recent.js";

type Note = { kind: string; sent?: boolean; frame?: string };
type Video = { id: string; revision?: string; startFrame?: number; name: string; url: string; notes: Note[]; effects: never[] };
const videos = new Map<string,Video>();
const frames = new Map<string,Note[]>();
export const framesFor = (turn: string) => frames.get(turn);

export function projectRows(state: LibraryState) {
  return sidebarRows(state.rows, state.project).filter(row => !row.standalone || row.id === state.selected);
}
const get = (project: string) => window.ave.call("project.get", { project });
const videoAssets = (p: Project) => p.assets.filter(a => a.info.video && !isStill(a));
export function reviewVideo(project: string, clip: Pick<Video, "name" | "url"> & { id?: string; revision?: string; startFrame?: number }) {
  const id = clip.id ?? clip.url;
  const key = project + "/" + id;
  const video = videos.get(key) ?? { id, revision:clip.revision, startFrame:clip.startFrame, name: clip.name, notes: [], effects: [], url: clip.url };
  video.url = clip.url;
  videos.set(key, video);
  return video;
}
export async function loadProject(id: string) {
  const [p, files] = await Promise.all([get(id), window.ave.workspaceVideos(id)]);
  const activity = library.get().rows.find(r => r.id === id)?.activity;
  return {
    id, name: p.name, active: p.activeBranch, files,
    threads: p.branches.map(b => ({ ...b, busy: ["running","queued","waiting"].includes(
      activity?.find(a => a.branch === b.id)?.turn ?? "") })),
    videos: videoAssets(p).map(a => reviewVideo(id, { id:a.id, name:a.name,
      url:window.ave.media({kind:"source", project:id, revision:p.revision, asset:a.id, rendition:"edit"}) })),
  };
}
export async function openTimeline(id: string) { library.adopt(await get(id)); }
export async function addVideo(id: string, file?: {token:string}) {
  const p = await get(id);
  const result = file ? await window.ave.attach(versionOf(p),file.token) : await window.ave.importFiles(versionOf(p));
  if (!result) return;
  library.adopt(result);
  return videoAssets(result).at(-1)?.id ?? "";
}
export async function sendReview(project: string, video: Video, notes: Note[], target: string, text: string, model: string) {
  let p = await get(project);
  const allowEdits = sessionStorage.getItem("ave.mode." + p.activeBranch) !== "plan";
  if (video.revision && (target === "new" ? p.revision : p.branches.find(b => b.id === target)?.head) !== video.revision)
    throw new Error("请选择与这版成片一致的对话");
  if (target !== "new" && target !== p.activeBranch) {
    p = await window.ave.call("branch.switch", { ...versionOf(p), branch: target });
  }
  const asset = p.assets.find(a => a.id === video.id);
  if (!asset && !video.revision) throw new Error("该对话没有此素材，请选择包含此视频的对话");
  if (target === "new") {
    p = await window.ave.call("branch.fork", { ...versionOf(p), fresh:true, name: video.name.slice(0,48)+" · 批注" });
  }
  library.adopt(p);
  const edit = allowEdits && notes.some(n => n.kind === "改变") && sessionStorage.getItem("ave.mode."+p.activeBranch) !== "plan";
  const reference = video.revision ? "批注时间相对视频开头，视频起点为成片时间线第 " + (video.startFrame ?? 0) + " 帧（从零计）" :
    "素材 ID " + asset!.id + "。时间为原片时间";
  const turn = await window.ave.call("chat.ask", { ...versionOf(p), prompt: {
    mode: edit ? "edit" : "plan", model: model || undefined,
    text: text + "\n\n" + reference + "，坐标从画面左上角起算。请先查看对应画面，回答疑问，" +
      (edit ? "按改变项执行剪辑并复查。" : "只分析，不执行修改。"),
  }});
  frames.set(turn.id,notes.slice());
  if (frames.size > 100) frames.delete(frames.keys().next().value!);
  for (const n of notes) n.sent = true;
  library.refresh();
}
