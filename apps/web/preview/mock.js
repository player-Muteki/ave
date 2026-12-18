import openai from "@lobehub/icons-static-svg/icons/openai.svg?url";
import claude from "@lobehub/icons-static-svg/icons/claude.svg?url";
import gemini from "@lobehub/icons-static-svg/icons/gemini.svg?url";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek.svg?url";
// Browser-only demo. Nothing here is imported by the desktop entry point.
import { requestCut, propose } from "../src/cut/cut-session.js";
import { library } from "../src/library.ts";

const id = () => crypto.randomUUID();
const copy = structuredClone;
const projects = [], jobs = [], turns = [], sources = new Map();
const message = (kind, text, extra) => ({ id: id(), kind, text, at: Date.now(), ...extra });
const current = p => p.versions.get(p.activeBranch);
const snapshot = p => {
  const { versions, ...meta } = p;
  const { undo, redo, data } = current(p);
  return { ...meta, ...data, canUndo: !!undo.length, canRedo: !!redo.length };
};
function fork(p, name) {
  const key = id();
  const old = current(p);
  p.versions.set(key, { data: copy(old.data), messages: copy(old.messages), undo: [], redo: [] });
  p.branches.push({ id: key, name });
  p.activeBranch = key;
}
function project(name, width, height, fps) {
  const key = id();
  const data = {
    version: 1, revision: id(), assets: [], changes: [], cursor: { frame: 0, selection: [] },
    timeline: { width, height, fps, frames: 0, tracks: [{ name: "V1", kind: "video", clips: [] }] },
    filter: "none",
  };
  const p = { name, id: id(), notify: true, activeBranch: key, branches: [{ id: key, name: "主线" }],
    versions: new Map([[key, { data, messages: [], undo: [], redo: [] }]]) };
  projects.push(p);
  return p;
}
function update(p, changes, branch = current(p)) {
  branch.undo.push(branch.data);
  branch.redo = [];
  branch.data = { ...branch.data, ...changes, decision: undefined, revision: id(), version: branch.data.version + 1 };
}
function addMedia(p, name, url, frames, video = true) {
  const asset = { id: id(), name, item: current(p).data.assets.length + 1, info: { video, audio: frames !== 1, frames } };
  sources.set(asset.id, url);
  const { assets, timeline } = current(p).data;
  const clip = { id: id(), name, item: asset.item, start: 0, end: frames, speed: 1, enabled: true, sourceIn: 0 };
  update(p, { assets: [...assets, asset], filter: "none", changes: [],
    timeline: { ...timeline, frames, tracks: [{ name: video ? "V1" : "A1", kind: video ? "video" : "audio", clips: [clip] }] } });
}
function finish(job) {
  job.status = "succeeded";
  const { width, height, frames, fps } = job.timeline;
  job.result = { blob: { bytes: 1128375 }, qa: { width, height, streams: 2, decodedFrames: frames, duration: frames * fps.den / fps.num } };
  if (job.input.kind === "document") job.result = { blob: { bytes: 900 }, document: {
    format: job.input.command?.format ?? "xml", warnings: [], records: 1 } };
}
function run(job) {
  job.status = "running";
  job.step = job.input.kind === "export" ? "编码视频" : "处理素材";
  job.startedAt = Date.now();
  job.duration = 6500;
  setTimeout(() => {
    if (job.status !== "running") return;
    finish(job);
    library.refresh();
  }, job.duration);
}
function task(p, input, instant = false, key = p.activeBranch) {
  const { timeline, version, revision, assets } = p.versions.get(key).data;
  const labels = { preview: "生成预览", proxy: "生成代理", export: "导出成片", document: "导出工程" };
  const job = { id: id(), project: p.id, branch: key, revision, version, timeline, createdAt: Date.now(),
    label: labels[input.kind] + " · 模拟", input, asset: input.asset ?? assets.at(-1)?.id };
  jobs.unshift(job);
  if (instant) finish(job);
  else if (["export", "document"].includes(input.kind)) {
    job.status = "waiting";
    job.approval = { digest: id(), expiresAt: Date.now() + 900000, summary: "模拟导出审批。不会渲染或写入磁盘。" };
  } else run(job);
  return job;
}
const demo = project("花间 · 微距短片", 960, 540, { num: 30000, den: 1001 });
addMedia(demo, "花间.mp4", __SAMPLE__, 150);
task(demo, { kind: "preview" }, true);
fork(demo, "暖色版");
update(demo, { filter: "sepia(.35) saturate(1.35)", changes: [
  { type: "modify", track: "V1", name: "暖色调色", start: 0, end: 150 },
] });
function previewAttachment(p, branch) {
  const asset = branch.data.assets.at(-1);
  return asset?.info.video && asset.info.frames > 1 ? { video: { id: asset.id, sourceName: asset.name, name: asset.name.replace(/\.[^.]+$/, "") + " · " +
    p.branches.find(t => p.versions.get(t.id) === branch).name + ".mp4",
    url: sources.get(asset.id), filter: branch.data.filter } } : undefined;
}
current(demo).messages.push(message("user", "把花朵调得暖一点，保留背景细节。"),
  message("tool", "调整色温与饱和度", { tool: "画面调色", status: "succeeded", elapsedMs: 850 }),
  message("assistant", "已调暖花朵的颜色，保留了背景细节。", previewAttachment(demo, current(demo))));
task(demo, { kind: "preview" }, true);
project("空白草稿", 1920, 1080, { num: 30, den: 1 });

function standaloneChat(name = "新聊天") {
  const draft = project(name, 1920, 1080, { num: 30, den: 1 });
  draft.standalone = true;
  draft.branches[0].name = name;
  draft.branches[0].updated = Date.now();
  return draft;
}

const example = standaloneChat("短片开场怎么剪");
current(example).messages.push(message("user", "短片开场怎么剪？"),
  message("assistant", "先用两秒特写抓住视线，再切到全景交代环境。"));

function ask(p, { text, mode, annotations }, duration = 9000, key = p.activeBranch) {
  const b = p.versions.get(key);
  const cut = !annotations && mode==="edit" && requestCut(key,text);
  if (cut) duration=1300;
  const thread = p.branches.find(t => t.id === key);
  thread.updated = Date.now();
  if ((p.standalone || thread.fresh) && !b.messages.length) thread.name = text.trim().split("\n")[0].slice(0, 60);
  const turn = b.turn = { id: id(), mode, status: "running", project: p.id, branch: key,
    createdAt: Date.now(), title: text, step: "读取时间线", duration };
  turns.unshift(turn);
  for (const [fraction, step] of [[.25, "检查关键帧"], [.55, mode === "plan" ? "整理剪辑建议" : "调整画面参数"], [.82, mode === "plan" ? "生成方案" : "生成预览"]]) {
    setTimeout(() => {
      if (turn.status !== "running") return;
      turn.step = step;
      library.refresh();
    }, duration * fraction);
  }
  b.messages.push(message("user", text, annotations && { reviewFrames: annotations.notes }));
  setTimeout(() => {
    if (turn.status !== "running") return;
    b.messages.push(message("tool", "模拟读取当前时间线", { tool: "检查画面", status: "succeeded", elapsedMs: 530 }));
    library.refresh();
  }, 580);
  setTimeout(() => {
    if (turn.status !== "running") return;
    const prompt = turn.extra ?? text;
    const [name, filter] = /黑白|灰度/.test(prompt) ? ["黑白", "grayscale(1)"] :
      /冷|蓝/.test(prompt) ? ["冷色", "hue-rotate(35deg) saturate(.85)"] :
      /原片|还原/.test(prompt) ? ["原色", "none"] :
      /暖|黄/.test(prompt) ? ["暖色", "sepia(.5) saturate(1.4)"] :
      /暗/.test(prompt) ? ["暗调", "brightness(.7)"] : ["提亮", "brightness(1.22) contrast(1.1)"];
    let answer = "建议采用「" + name + "」效果，保留暗部细节。";
    if (annotations) {
      const edits = annotations.notes.filter(n => n.kind === "改变");
      const applied = [];
      for (const note of edits) {
        const effect = reviewEffects.find(([match]) => match.test(note.text));
        if (effect) applied.push({ ...note, filter: effect[1] });
      }
      if (applied.length) {
        annotations.video.effects = [...annotations.video.effects.filter(old => !applied.some(n => n.id === old.id)), ...applied];
        task(p, { kind: "preview", asset: annotations.video.id }, true, key);
      }
      answer = applied.length ? "已模拟 " + applied.length + " 处调整，可在监看中查看「" + annotations.video.name + "」。" : "";
      if (edits.length > applied.length) answer += "已记录 " + (edits.length - applied.length) + " 条修改要求，暂未应用到画面。";
      if (edits.length !== annotations.notes.length) answer += "已整理待确认的问题，保留了对应时间和画面位置。";
    }
    else if (cut) answer = propose(cut,prompt);
    else if (!b.data.assets.length) answer = "当前项目还没有素材。";
    else if (mode === "edit") {
      update(p, { filter, changes: [{ type: "modify", name, track: "V1", start: 0, end: b.data.timeline.frames }] }, b);
      task(p, { kind: "preview" }, true, key);
      answer = "已应用「" + name + "」效果。";
    }
    turn.status = "succeeded";
    turn.step = answer;
    b.messages.push(message("assistant", answer, cut ? {video:cut.session.clip} : mode === "edit" && !annotations ? previewAttachment(p, b) : undefined));
    library.refresh();
  }, duration);
}
function rows() {
  return projects.map(p => ({ id: p.id, name: p.name, threads: p.branches, standalone: p.standalone, activeBranch: p.activeBranch,
    activity: p.branches.map(({ id }) => {
      const count = status => jobs.filter(j => j.branch === id && j.status === status).length;
      return { branch: id, turn: p.versions.get(id).turn?.status, queued: 0, running: count("running"), waiting: count("waiting") };
    }) }));
}
const providers = {
  openai: { name: "OpenAI", logo: openai, remaining: 72 },
  anthropic: { name: "Anthropic", logo: claude, remaining: 58 },
  google: { name: "Google", logo: gemini, remaining: 85 },
  deepseek: { name: "DeepSeek", logo: deepseek, remaining: 46 },
};
const catalog = { subscription: true, automatic: "demo", models: [
  { id: "demo", provider: "openai", label: "GPT-6.3-Astra", vision: true },
  { id: "fast", provider: "openai", label: "GPT-6.3-Fast" },
  { id: "claude", provider: "anthropic", label: "Claude", vision: true },
  { id: "gemini", provider: "google", label: "Gemini", vision: true },
  { id: "deepseek", provider: "deepseek", label: "DeepSeek" },
] };
function dispatch(method, args) {
  const p = projects.find(x => x.id === args.project);
  const b = p && current(p);
  const job = jobs.find(j => j.id === args.job);
  switch (method) {
    case "project.list": return rows().slice(args.offset ?? 0);
    case "project.get":
      document.documentElement.style.setProperty("--demo-filter", b.data.filter);
      return snapshot(p);
    case "project.create": return snapshot(project(args.name, args.width, args.height, { num: args.fps, den: 1 }));
    case "project.notify": p.notify = args.enabled; return snapshot(p);
    case "project.navigate": {
      const data = b[args.direction].pop();
      if (data) {
        b[args.direction === "undo" ? "redo" : "undo"].push(b.data);
        b.data = data;
      }
      return snapshot(p);
    }
    case "branch.fork": fork(p, args.name); return snapshot(p);
    case "branch.switch": p.activeBranch = args.branch; return snapshot(p);
    case "chat.page": return { messages: b.messages, more: false, turn: b.turn };
    case "chat.ask": return ask(p, args.prompt);
    case "chat.stop":
    case "chat.steer": {
      const branch = projects.flatMap(x => [...x.versions.values()]).find(x => x.turn?.id === args.turn);
      if (method === "chat.stop") branch.turn.status = "cancelled";
      else branch.turn.extra = args.text;
      branch.messages.push(args.text ? message("user", args.text) : message("assistant", "已停止本次操作。"));
      return;
    }
    case "review.list": case "device.list": case "worker.list": return [];
    case "review.current": return b.data.decision;
    case "review.decide": return b.data.decision = { ...args, revision: b.data.revision, at: Date.now() };
    case "job.list": return jobs.filter(j => j.project === p.id);
    case "job.get": return job;
    case "job.preview": case "job.proxy": case "job.document": case "job.export":
      return task(p, { ...args, kind: method.slice(4) });
    case "job.approve":
      job.approval.granted = args.allow;
      if (args.allow) run(job);
      else job.status = "rejected";
      return job;
    case "job.cancel": job.status = "cancelled"; return job;
    case "model.logout": catalog.subscription = false; return catalog;
    case "model.login": catalog.subscription = true; return catalog;
    case "model.prefer": catalog.preferred = args.preferred; return catalog;
    case "model.cancel": case "model.catalog": return catalog;
    case "device.invite": return { demo: true, role: args.role, expiresAt: Date.now() + 300000 };
    case "workstation.activity": return {};
    default: throw new Error("预览中暂未模拟 " + method);
  }
}
let dropped = [];
addEventListener("drop", e => { dropped = [...e.dataTransfer.files]; }, true);
function pick() {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "video/*,audio/*,image/*";
    input.onchange = () => resolve([...input.files]);
    input.oncancel = () => resolve([]);
    input.click();
  });
}
async function importFiles({ project }, drop) {
  const [file] = drop ? dropped : await pick();
  dropped = [];
  if (!file) return;
  const p = projects.find(x => x.id === project);
  const url = URL.createObjectURL(file);
  let frames = 1;
  if (!file.type.startsWith("image/")) {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.src = url;
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("浏览器无法播放此文件，请尝试 MP4。"));
    });
    const { num, den } = current(p).data.timeline.fps;
    frames = Math.max(2, Math.round(video.duration * num / den));
  }
  addMedia(p, file.name, url, frames, !file.type.startsWith("audio/"));
  if (frames > 1) task(p, { kind: "preview" }, true);
  return snapshot(p);
}
export function saveCut(project, changes) {
  const p = projects.find(x => x.id === project);
  update(p, changes);
  task(p, { kind: "preview" }, true);
  return snapshot(p);
}
const status = { connected: true, lan: false, relayConfigured: false, generation: 1 };
const listeners = new Set();
const noop = () => () => {};
// One finite sample run, independent of the active editing project.
const sampleTask = project("花园随拍", 960, 540, { num: 30000, den: 1001 });
addMedia(sampleTask, "花间.mp4", __SAMPLE__, 150);
ask(sampleTask, { text: "调暖花朵色调，保留背景细节", mode: "edit" }, 120000);

window.ave = {
  providers,
  taskFeed: () => ({
    projects: projects.map(p => ({ id: p.id, name: p.standalone ? p.branches[0].name : p.name,
      branches: p.branches.map(b => ({ ...b, version: p.versions.get(b.id).data.version })) })),
    jobs, turns,
  }),
  chooseSource: chooseReviewFolder,
  projectOptions(projectId, folders, memory) {
    const target = projects.find(p => p.id === projectId);
    target.options = { folders, memory };
  },
  projectActions: {
    createChat(projectId) {
      const p = projects.find(x => x.id === projectId);
      fork(p, "新聊天");
      current(p).messages = [];
      p.branches.at(-1).fresh = true;
      return copy(snapshot(p));
    },
    options(projectId) {
      const options = projects.find(x => x.id === projectId)?.options ?? { folders: [], memory: "default" };
      return { ...copy(options), names: Object.fromEntries(options.folders.map(k => [k, directories.get(k)?.name ?? k])) };
    },
    save(projectId, name, options) {
      const p = projects.find(x => x.id === projectId);
      Object.assign(p, { name, options });
      library.refresh();
    },
    removeChat(projectId, branch) {
      const p = projects.find(x => x.id === projectId);
      if (!p?.versions.has(branch)) return;
      if (p.standalone && p.branches.length === 1) return this.remove(projectId);
      if (p.branches.length === 1) this.createChat(projectId);
      const index = p.branches.findIndex(t => t.id === branch);
      p.branches.splice(index, 1);
      p.versions.delete(branch);
      if (p.activeBranch === branch) p.activeBranch = (p.branches[index] ?? p.branches.at(-1)).id;
      for (const list of [jobs, turns]) {
        for (const item of list.filter(t => t.branch === branch)) {
          item.status = "cancelled";
          list.splice(list.indexOf(item), 1);
        }
      }
      if (library.get().selected === projectId) library.adopt(copy(snapshot(p)));
      else library.refresh();
    },
    remove(projectId) {
      const index = projects.findIndex(x => x.id === projectId);
      if (index < 0) return;
      projects.splice(index, 1);
      for (const list of [jobs, turns]) {
        for (const item of list.filter(t => t.project === projectId)) {
          item.status = "cancelled";
          list.splice(list.indexOf(item), 1);
        }
      }
      if (library.get().selected === projectId) library.adopt(copy(snapshot(projects[0] ?? standaloneChat())));
      else library.refresh();
    },
  },
  newChat: () => copy(snapshot(standaloneChat())),
  async call(method, args = {}) {
    const result = dispatch(method, args);
    if (!/\.(list|get|page|current|catalog|activity)$/.test(method)) library.refresh();
    return copy(result);
  },
  status: async () => copy(status),
  onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  async lan(value) { status.lan = value; listeners.forEach(fn => fn(copy(status))); return copy(status); },
  onTransfer: noop, onSelect: noop, onEvent: noop, onClose: noop, onPause: noop,
  media: target => sources.get(target.asset ?? jobs.find(j => j.id === target.id)?.asset),
  importFiles,
  async saveFilm() { alert("模拟保存完成。预览模式不会生成文件。"); return false; },
};


export function runScheduled({ project, branch, text }) {
  const p = projects.find(item => item.id === project);
  if (!p?.versions.has(branch)) return "项目已删除";
  if (p.versions.get(branch).turn?.status === "running") return "会话忙碌";
  ask(p, { text, mode: "plan" }, 9000, branch);
  library.refresh();
  return "已触发";
}

// Local review data stays in this tab. Never send files or notes to a service.
const directories = new Map();
const reviewFiles = new Map();
const reviewEffects = [
  [/黑白|灰度/, "grayscale(1)"], [/模糊|打码/, "blur(12px)"],
  [/暖|黄/, "sepia(.55) saturate(1.45)"], [/冷|蓝/, "hue-rotate(35deg)"],
  [/暗|压低曝光/, "brightness(.65)"], [/提亮|亮一点|增亮/, "brightness(1.4)"],
  [/还原|原色/, "none"],
];
const isVideo = file => file.type.startsWith("video/") || /\.(mp4|m4v|webm|mov|mkv|ogv)$/i.test(file.name);
function localVideo(file) {
  return { id: id(), name: file.name, file, path: file.webkitRelativePath, notes: [], effects: [] };
}
function chooseReviewFolder() {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.multiple = true;
    input.oncancel = () => resolve(null);
    input.onchange = () => {
      const files = Array.from(input.files);
      if (!files.length) return resolve(null);
      const token = id(), name = files[0].webkitRelativePath.split("/")[0];
      directories.set(token, { name, videos: files.filter(isVideo).map(localVideo) });
      resolve({ token, name });
    };
    input.click();
  });
}
function reviewVideo(project, clip) {
  if (!reviewFiles.has(project)) reviewFiles.set(project, new Map());
  const workspace = reviewFiles.get(project);
  const key = clip.id ?? clip.url;
  if (!workspace.has(key)) {
    workspace.set(key, { id: key, name: clip.sourceName ?? clip.name, url: clip.url, notes: [], effects: [] });
  }
  return workspace.get(key);
}
export function reviewProjects() {
  return projects.filter(p => !p.standalone).map(p => {
    if (!reviewFiles.has(p.id)) reviewFiles.set(p.id, new Map());
    const workspace = reviewFiles.get(p.id);
    for (const b of p.versions.values()) {
      for (const asset of b.data.assets) {
        if (asset.info.video && asset.info.frames > 1 && !workspace.has(asset.id))
          workspace.set(asset.id, { id: asset.id, name: asset.name, url: sources.get(asset.id), notes: [], effects: [] });
      }
    }
    const folders = (p.options?.folders ?? []).flatMap(k => directories.get(k)?.videos ?? []);
    return { id: p.id, name: p.name, videos: [...workspace.values(), ...folders],
      threads: p.branches.map(t => ({ ...t, busy: p.versions.get(t.id).turn?.status === "running" })),
      active: p.activeBranch };
  });
}
export function importVideos(project, files) {
  const workspace = reviewFiles.get(project);
  for (const file of files.filter(isVideo)) {
    const video = localVideo(file);
    workspace.set(video.id, video);
  }
}
export function sendReview(project, video, notes, destination, text) {
  const p = projects.find(x => x.id === project);
  if (!p || !notes.length) throw new Error("请重新选择项目或批注");
  if (destination === "new") {
    window.ave.projectActions.createChat(p.id);
    const thread = p.branches.at(-1);
    thread.fresh = false;
    thread.name = video.name + " · 批注";
  } else {
    const b = p.versions.get(destination);
    if (!b || b.turn?.status === "running") throw new Error("该会话不可用，请选择其他会话");
    p.activeBranch = destination;
  }
  const batch = notes.map(n => ({ ...n }));
  ask(p, { text, mode: batch.some(n => n.kind === "改变") ? "edit" : "plan",
    annotations: { video, notes: batch } }, 1800);
  for (const note of notes) note.sent = true;
  library.adopt(copy(snapshot(p)));
}

window.ave.reviewAdapter = { reviewVideo, reviewProjects, importVideos, sendReview };
