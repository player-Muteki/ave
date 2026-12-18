import { type ReactNode, useSyncExternalStore, useEffect, useRef, useState } from "react";
import { type LucideIcon, BookOpen, Gift, ChevronRight, LifeBuoy, ArrowLeft, Bell, Captions, HardDrive, ShieldCheck, FileOutput, Video, Settings2, SlidersHorizontal, CircleUserRound, Cpu, Keyboard, Pencil, Search, Smartphone, Sun } from "lucide-react";
import { Settings, type Catalog } from "./dialogs.js";
import type { Status } from "@ave/client-sdk";
import type { Params } from "@ave/contracts";
import { versionOf } from "@ave/client-sdk";
import { library } from "./library.js";
import { formatBytes, message } from "./ui.js";
import "./preferences.css";

type Group = [string, [string, LucideIcon, string][]];
const groups: Group[] = [
  ["个人资料", [["个人资料", CircleUserRound, "头像 名称"]]],
  ["账户", [["账户", CircleUserRound, "登录 退出 ChatGPT 套餐"],["受信任设备",ShieldCheck,"配对 吊销"]]],
  ["应用", [["常规",Settings2,"启动"],["外观", Sun, "浅色 深色 主题"],["通知",Bell,"提醒"],["键盘快捷键",Keyboard,"快捷操作"]]],
  ["剪辑", [["项目默认参数",Video,"分辨率 帧率"],["字幕与字体",Captions,"文字"],["导出预设",FileOutput,"格式"]]],
  ["智能助手", [["模型与提供商",Cpu,"默认模型 GPT Claude Gemini DeepSeek"],["工具与审批",SlidersHorizontal,"权限"]]],
  ["数据与集成", [["存储与缓存",HardDrive,"空间"],["远程连接",Smartphone,"手机 局域网"]]],
];
function Choice({name,id,values}:{name:string; id:string; values:string[]}) {
  const key = "ave."+id;
  return <Row name={name}><select aria-label={name} defaultValue={localStorage.getItem(key) ?? values[0]}
    onChange={e=>localStorage.setItem(key,e.target.value)}>
    {values.map(v=><option key={v} value={v}>{v==="h264"?"H.264 · MP4":v==="hevc"?"HEVC · MP4":v}</option>)}
  </select></Row>;
}
const shortcuts = [["打开设置","⌘ ,"],["键盘快捷键","⌘ /"],["回到对话","⌘ L"],["监看","⌘ 1"],["发送消息","Enter"],["换行","⇧ Enter"],["添加批注","⌘ Enter"]];
function Row({name, children}: {name:string; children:ReactNode}) {
  return <div className="pref-row"><span>{name}</span>{children}</div>;
}
export type PreferencesData = { catalog?: Catalog; update(value: Catalog):void; status: Status };
type Props = PreferencesData & {
  profile: { name:string }; avatar: ReactNode; initial:string; plan?:string;
  edit():void; close():void; light:boolean; setLight(value:boolean):void;
};
export function Preferences({ initial, profile, avatar, edit, light, setLight, close, status, catalog, update, plan }: Props) {
  const {project} = useSyncExternalStore(library.subscribe,library.get);
  const root = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(initial), [query, search] = useState("");
  const [busy, setBusy] = useState(false), [error, warn] = useState("");
  useEffect(()=>{
    const dialog = root.current!;
    const before = document.activeElement;
    dialog.showModal();
    return ()=>{ dialog.close(); if (before instanceof HTMLElement) before.focus(); };
  },[]);
  async function call<M extends "model.login" | "model.logout" | "model.prefer">(method:M, params:Params<M>) {
    setBusy(true); warn("");
    try { update(await window.ave.call(method,params)); }
    catch(e) { warn(message(e)); }
    finally { setBusy(false); }
  }
  const find = query.trim().toLowerCase();
  const sections = groups.map<Group>(([title, rows])=>[title,rows.filter(([label,,tags])=>
    (label+" "+tags).toLowerCase().includes(find))]).filter(([,rows])=>rows.length);
  return <dialog className="prefs" aria-label="设置" ref={root} onCancel={e=>{e.preventDefault();close();}}
    onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}>
    <nav aria-label="设置分类" className="scroll">
      <button className="pref-back" onClick={close}><ArrowLeft/>返回工作区</button>
      <label className="pref-search"><Search/><input type="search" aria-label="搜索设置" placeholder="搜索"
        value={query} onChange={e=>search(e.target.value)} onKeyDown={e=>{
          if(e.key==="Enter" && sections.length) setPage(sections[0][1][0][0]);
        }}/></label>
      {sections.map(([title,rows])=><div key={title}><h3>{title}</h3>
        {rows.map(([name,Icon])=><button key={name} aria-label={name} aria-current={name===page?"page":undefined} onClick={()=>setPage(name)}>
          {name==="个人资料"?<>{avatar}<span className="truncate">{profile.name}</span></>:<><Icon/>{name}</>}</button>)}
      </div>)}
      {!sections.length && <p>没有匹配的设置</p>}
    </nav>
    <section className="scroll" key={page}>
      <div className="pref-content">
        <h1>{page}</h1>
        {page==="常规" && <Choice name="启动时打开" id="start" values={["聊天","监看"]}/>}
        {page==="项目默认参数" && <>
          <Choice name="新建项目分辨率" id="size" values={["1920×1080","1080×1920","3840×2160","1080×1080"]}/>
          <Choice name="帧率" id="fps" values={["24","25","30","60"]}/>
        </>}
        {page==="导出预设" && <Choice name="默认视频格式" id="format" values={["h264","hevc"]}/>}
        {page==="通知" && (project ? <Row name="当前项目通知"><input type="checkbox" aria-label="当前项目通知"
          checked={project.notify} disabled={busy || !status.connected} onChange={async e=>{
            setBusy(true); warn("");
            try {
              const next = await window.ave.call("project.notify",{...versionOf(project),enabled:e.target.checked});
              if(library.get().selected===next.id) library.adopt(next);
            } catch(e) { warn(message(e)); } finally { setBusy(false); }
          }}/></Row> : <p>打开项目后可设置通知。</p>)}
        {page==="存储与缓存" && <>{project && <Row name="当前项目素材大小">
          {formatBytes(project.assets.reduce((sum,a)=>sum+Number(a.source.bytes),0))}</Row>}<p>暂不支持手动清理缓存。</p></>}
        {page==="字幕与字体" && <p>暂不支持设置全局字幕样式和字体。</p>}
        {page==="工具与审批" && <p>请在对话中查看待审批的操作。可在「受信任设备」中检查哪些设备拥有审批权限。</p>}
        {page==="个人资料" && <>
          <h2>详细信息</h2>
          <Row name="头像"><button aria-label="更换头像" onClick={edit}>{avatar}<Pencil/></button></Row>
          <Row name="显示名称"><button onClick={edit}><span className="truncate">{profile.name}</span><Pencil/></button></Row>
        </>}
        {page==="账户" && <>
          <Row name="ChatGPT">{catalog?.subscription?"已登录":"未登录"}</Row>
          {catalog?.subscription && plan && <Row name="套餐">{plan}</Row>}
          <h2>登录管理</h2>
          <Row name="ChatGPT 账户">{status.signing ?
            <button className="outline" onClick={()=>window.ave.call("model.cancel",{}).catch(e=>warn(message(e)))}>取消登录</button>
            : catalog?.subscription ?
            <button className="outline" disabled={busy || !status.connected} onClick={()=>call("model.logout",{})}>退出登录</button> :
            <div className="actions"><button className="outline" disabled={busy || !status.connected} onClick={()=>call("model.login",{method:"device_code"})}>使用设备码</button>
              <button className="primary" disabled={busy || !status.connected} onClick={()=>call("model.login",{method:"browser"})}>登录</button></div>}
          </Row>
        </>}
        {page==="模型与提供商" && <><h2>剪辑助手</h2>
          <Row name="默认模型"><select aria-label="默认模型" disabled={busy || !status.connected} value={catalog?.preferred ?? ""}
            onChange={e=>call("model.prefer",{preferred:e.target.value || null})}>
            <option value="">自动选择</option>
            {catalog?.preferred && !catalog.models.some(m=>m.id===catalog.preferred) &&
              <option value={catalog.preferred} disabled>已指定的模型不可用</option>}
            {catalog?.models.map(m=><option value={m.id} key={m.id}>{m.label}</option>)}
          </select></Row></>}
        {page==="外观" && <><h2>界面</h2>
          <Row name="主题"><select aria-label="主题" value={light?"light":"dark"} onChange={e=>setLight(e.target.value==="light")}>
            <option value="light">浅色</option><option value="dark">深色</option>
          </select></Row></>}
        {(page==="远程连接" || page==="受信任设备") && <><Settings remote devicesOnly={page==="受信任设备"} status={status} catalog={catalog} update={update} run={action=>{warn(""); void action().catch(e=>warn(message(e)));}}/></>}
        {page==="键盘快捷键" && <><h2>常用操作</h2>{shortcuts.map(([label,keys])=>
          <Row key={label} name={label}><kbd>{keys}</kbd></Row>)}</>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
    </section>
  </dialog>;
}

export function HelpMenu({ pick }: {pick(name:string):void}) {
  const anchor = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), timer = useRef<number>(undefined);
  const [expanded, setExpanded] = useState(false);
  function clear() { clearTimeout(timer.current); }
  useEffect(() => clear, []);
  function open(focus = false) {
    clear();
    const popup = menu.current!, box = anchor.current!.closest("#account-menu")!.getBoundingClientRect();
    popup.showPopover();
    popup.style.left = Math.max(6, Math.min(box.right + 5, innerWidth - popup.offsetWidth - 6)) + "px";
    popup.style.bottom = Math.max(6, Math.min(innerHeight - box.bottom, innerHeight - popup.offsetHeight - 6)) + "px";
    if (focus) popup.querySelector("button")?.focus();
  }
  function leave() {
    clear();
    timer.current = window.setTimeout(()=>menu.current?.hidePopover(),180);
  }
  return <div className="help-parent" onMouseEnter={()=>open()} onMouseLeave={leave}
    onKeyDown={e=>{
      if (e.key === "ArrowRight") { e.preventDefault(); open(true); }
      if ((e.key === "ArrowLeft" || e.key === "Escape") && expanded) {
        e.preventDefault(); menu.current?.hidePopover(); anchor.current?.focus();
      }
    }}>
    <button ref={anchor} aria-expanded={expanded} aria-controls="account-help"
      onClick={e=>open(!e.detail)}><LifeBuoy/>帮助<ChevronRight/></button>
    <div id="account-help" popover="auto" ref={menu} onMouseEnter={clear}
      onToggle={e=>setExpanded(e.newState==="open")}>
      <button onClick={()=>pick("新功能")}><Gift/>新功能</button><hr/>
      <button onClick={()=>pick("设置远程连接")}><Smartphone/>设置远程连接</button>
      <button onClick={()=>pick("键盘快捷键")}><Keyboard/>键盘快捷键<kbd>⌘/</kbd></button>
      <button onClick={()=>pick("用户指南")}><BookOpen/>用户指南</button>
    </div>
  </div>;
}
