import { useEffect, useRef, useState } from "react";
import { CirclePlay, PanelRight, History } from "lucide-react";
import { isVideoDelivery, pendingVideoDelivery, terminal, isStill, type Job, type ChatMessage, type Project } from "@ave/contracts";
import { ClipReview } from "./review.jsx";
import { versionOf, type LibraryState } from "@ave/client-sdk";
import type { PreviewRef } from "./chat-preview.js";
import { library } from "./library.js";
import { VersionBadge } from "./cut/versions.jsx";
import { IconButton, type Run } from "./ui.js";

export type Clip = { historyOpen?:number; reference?: {asset:string;revision:string}|{job:string}; name: string; url: string; id?: string; filter?: string; revision?: string; startFrame?: number };
export type OpenClip = (clip: Clip, trigger: HTMLButtonElement) => void;

function Link({ clip, open }: { clip: Clip; open: OpenClip }) {
  const menu=useRef<HTMLDivElement>(null);
  return <><button className="clip-link" title={clip.name} onContextMenu={e=>{
    e.preventDefault();const el=menu.current!;
    el.style.left=Math.min(innerWidth-180,e.clientX)+"px";el.style.top=Math.min(innerHeight-60,e.clientY)+"px";el.showPopover();
  }} onClick={e => open(clip, e.currentTarget)}>
    <CirclePlay size={16}/><span className="truncate">{clip.name}</span>
  </button><button className="version-badge" title="查看版本历史" onClick={e=>open({...clip,historyOpen:Date.now()},e.currentTarget)}><VersionBadge clip={clip}/></button>
  <div className="version-menu" popover="auto" ref={menu}><button onClick={e=>{menu.current?.hidePopover();open({...clip,historyOpen:Date.now()},e.currentTarget)}}><History/>查看版本历史</button></div></>;
}

export function VideoText({ text, project, open }: { text: string; project?: Project; open: OpenClip }) {
  const names = project?.assets.filter(a => a.info.video && !isStill(a) && a.name && text.includes(a.name))
    .sort((a,b) => b.name.length - a.name.length) ?? [];
  if (!names.length && !/https?:\/\//i.test(text)) return text;
  const pattern = [/https?:\/\/[^\s<>"，。！？（）【】]+?\.(?:mp4|mov|webm|m4v|ogv)(?:[?#][^\s<>"，。！？（）【】)]*)?/i.source,
    ...names.map(a => a.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))];
  return text.split(new RegExp("(" + pattern.join("|") + ")", "gi")).map((part,i) => {
    if (!(i % 2)) return part;
    const asset = names.find(a => a.name === part);
    if (project && asset) return <Link key={i} open={open} clip={{ reference:{asset:asset.id,revision:project.revision}, id: asset.id, name: asset.name, url: window.ave.media({
      kind:"source", project:project.id, revision:project.revision, asset:asset.id, rendition:"edit"
    }) }}/>;
    if (!/^https?:\/\//i.test(part)) return part;
    try {
      const url = new URL(part);
      return <Link key={i} open={open} clip={{ name: decodeURIComponent(url.pathname.split("/").pop()!), url: url.href }}/>;
    } catch { return part; }
  });
}

function ProgramLink({ preview, state, open, run }: {
  preview: PreviewRef; state: LibraryState; open: OpenClip; run: Run;
}) {
  const p = state.project!;
  const [retry, setRetry] = useState<string>();
  const [missing, setMissing] = useState(false);
  const completed = state.jobs.find(j => j.project === p.id && j.revision === preview.revision &&
    j.input.kind === "preview" && !j.input.range && j.status === "succeeded" && j.result?.qa &&
    !j.result.qa.still && (p.revision !== j.revision || !p.captionCount || j.input.burnCaptions));
  const original = state.jobs.find(j => j.id === preview.job);
  const id = preview.delivery ? preview.job : retry ?? (original?.status === "succeeded" ? preview.job : completed?.id ?? preview.job);
  const matches = (j: Job) => j.project === p.id && j.revision === preview.revision &&
    (preview.delivery ? j.branch === p.activeBranch && (isVideoDelivery(j) || pendingVideoDelivery(j) || terminal(j.status) && j.input.kind === "export" && j.status !== "succeeded") :
      j.input.kind === "preview" && !j.input.range);
  const job = state.jobs.find(j => j.id === id && matches(j));
  // An older reply can be outside the first page of jobs.
  useEffect(() => {
    if (!id || job) return;
    let active = true;
    window.ave.call("job.get", { job:id }).then(result => {
      if (active && matches(result)) library.includeJob(result);
      else if (active) setMissing(true);
    }).catch(() => { if (active) setMissing(true); });
    return () => { active = false; };
  }, [id, job, p.id, p.activeBranch, preview.revision, preview.delivery]);
  const range = job?.input.kind === "export" ? job.input.options.range : undefined;
  const ext = job?.result?.blob.mediaType === "video/quicktime" ? ".mov" : ".mp4";
  const name = p.name + (preview.delivery ? " · 导出成片 v" : " · 修改版 v") + preview.version + ext;
  if (job?.status === "succeeded" && job.result?.qa && !job.result.qa.still) {
    return <Link open={open} clip={{ reference:{job:job.id}, name, id:"preview:"+job.id, revision:job.revision, startFrame:range?.start,
      url:window.ave.media({kind:"job", id:job.id}) }}/>;
  }
  if (id && !missing && (!job || ["running","queued"].includes(job.status)))
    return <small role="status">{name} · 正在渲染</small>;
  if (preview.delivery) return <small>导出成片不可用</small>;
  if (p.revision !== preview.revision) return <small>此版本的预览不可用</small>;
  return <button className="clip-link" onClick={() => run(async () => {
    const result = await window.ave.call("job.preview", versionOf(p));
    library.includeJob(result);
    setMissing(false);
    setRetry(result.id);
  })}><CirclePlay size={16}/>{id ? "重新渲染" : "生成完整预览"} · v{preview.version}</button>;
}

export function VideoAttachment({ item, open, state, preview, run }: {
  item: ChatMessage; open: OpenClip; state: LibraryState; preview?: PreviewRef; run: Run;
}) {
  const source = item.sourceVideo;
  const clip = source && state.project ? {
    reference:{asset:source.asset,revision:source.revision}, id:source.asset, name:source.name, url:window.ave.media({kind:"source",project:state.project.id,
      revision:source.revision,asset:source.asset,rendition:"edit"})
  } : (item as ChatMessage & { video?: Clip }).video;
  if (preview && state.project) return <div className="clip-attachment">
    <ProgramLink key={preview.revision} {...{preview,state,open,run}}/>
  </div>;
  return clip && <div className="clip-attachment"><Link clip={clip} open={open}/></div>;
}

export function VideoPanel({ clip, close, project, model, quote, open }: { open:OpenClip; quote(text: string): void; clip: Clip; close(): void; project: Project; model: string }) {

  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.querySelector("button")?.focus({preventScroll:true});
    const escape = (event: KeyboardEvent) => {
      if (event.key==="Escape" && document.fullscreenElement) {
        event.preventDefault();
        void document.exitFullscreen();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented && !document.fullscreenElement &&
          !document.querySelector("dialog[open], :popover-open")) close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
  return <><PreviewDivider/><aside className="clip-panel" aria-label="视频预览" ref={panel}>
    {clip.url ? <ClipReview quote={quote} clip={clip} project={project} model={model} closePanel={close} openClip={open}/> : <>
      <header><strong>选择视频</strong><span/><IconButton className="compact-close" icon={PanelRight} label="收起视频" onClick={close}/></header>
      <div className="scroll video-picker"><p>点击对话中的视频，或选择项目素材</p>
        {project.assets.filter(a=>a.info.video && !isStill(a)).map(a=><Link key={a.id} open={open} clip={{reference:{asset:a.id,revision:project.revision},id:a.id,name:a.name,url:window.ave.media({kind:"source",project:project.id,revision:project.revision,asset:a.id,rendition:"edit"})}}/>)}
      </div></>}
  </aside></>;
}

const splitKey = "ave.preview.chatPercent";
function PreviewDivider() {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef(0);
  useEffect(()=>{
    const el = ref.current!;
    const work = el.parentElement!;
    const saved = Number(localStorage.getItem(splitKey));
    if (saved > 0 && saved < 100) work.style.setProperty("--chat-width", saved+"%");
    const observer = new ResizeObserver(()=>{
      if (work.clientWidth) el.setAttribute("aria-valuenow", String(Math.round(el.previousElementSibling!.clientWidth/work.clientWidth*100)));
    });
    observer.observe(el.previousElementSibling!);
    return ()=>{ observer.disconnect(); work.style.removeProperty("--chat-width"); };
  },[]);
  function resize(x:number) {
    const work = ref.current!.parentElement!.getBoundingClientRect();
    const percent = Math.max(320,Math.min(work.width-380,x-work.left))/work.width*100;
    ref.current!.parentElement!.style.setProperty("--chat-width",percent+"%");
    return percent;
  }
  return <div className="preview-divider" ref={ref} role="separator" tabIndex={0}
    aria-label="对话与视频宽度" aria-orientation="vertical" title="拖动调整对话和视频宽度，双击恢复默认"
    onPointerDown={e=>{
      if (!e.isPrimary || e.button!==0) return;
      drag.current=e.clientX-e.currentTarget.getBoundingClientRect().left-5;
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e=>{
      if(e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX-drag.current);
    }}
    onLostPointerCapture={e=>{
      const width=e.currentTarget.parentElement!.style.getPropertyValue("--chat-width");
      if(width) localStorage.setItem(splitKey,String(parseFloat(width)));
    }}
    onDoubleClick={e=>{
      e.currentTarget.parentElement!.style.removeProperty("--chat-width");
      localStorage.removeItem(splitKey);
    }}
    onKeyDown={e=>{
      if(e.key!=="ArrowLeft" && e.key!=="ArrowRight") return;
      e.preventDefault();
      const x=e.currentTarget.getBoundingClientRect().left+5;
      localStorage.setItem(splitKey,String(resize(x+(e.key==="ArrowLeft"?-12:12))));
    }}/>;
}
