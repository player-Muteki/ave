import { useEffect, useState } from "react";
import { Bookmark, Puzzle } from "lucide-react";
import type { NativeV4Result as Result } from "@ave/contracts";
import { message } from "./ui.js";

export function Extensions() {
  const [workers, setWorkers] = useState<Result<"worker.list">>();
  const [error, warn] = useState("");
  useEffect(()=>{
    void window.ave.call("worker.list",{}).then(setWorkers).catch(e=>warn(message(e)));
  },[]);
  return <>
    <h2>视觉与音频处理服务</h2>
    {error ? <p role="alert">{error}</p> : !workers ? <p>正在读取…</p> :
      !workers.length ? <p>尚未配置处理服务。</p> : workers.map(w=>
        <div className="pref-row" key={w.id}><Puzzle/><span>{w.label}</span>
          {w.scope==="local"?"本机":w.destination} · {w.verified?"已验证":"尚未验证"}</div>)}
    <p>暂不支持安装第三方插件。</p>
  </>;
}

const samples = [
  ["片头模板","旅行日记","TRAVEL DIARY","linear-gradient(135deg,#305955,#b28c60)"],
  ["片头模板","城市夜色","MIDNIGHT","linear-gradient(150deg,#16152e,#72457e)"],
  ["贴图","星光","✦","radial-gradient(#865337,#392638)"],
  ["贴图","爱心","♡","linear-gradient(135deg,#ae5263,#572635)"],
  ["特效","柔光","","radial-gradient(circle at 30% 25%,#fff6d9,#e2ae84 20%,#424967 76%)"],
  ["转场","斜向划分","","linear-gradient(120deg,#245463 49%,#ecb590 50%)"],
];
export function Resources({page,browse}:{page:string; browse():void}) {
  const [saved, save] = useState(()=>localStorage.getItem("ave.saved")?.split(",").filter(Boolean) ?? []);
  const [query, search] = useState("");
  const items = samples.filter(([type,name])=>(page==="热门素材" || saved.includes(name)) && (type+name).includes(query.trim()));
  return <section className="resources scroll">
    <div className="pref-content"><h1>{page}</h1>
      {page==="插件" ? <Extensions/> : <>
        <p>{page==="热门素材"?"内置样式预览 · 收藏后可在资料库查看":"我的收藏 · 保存在本机"}，暂不支持应用到成片。</p>
        <input type="search" aria-label="搜索素材" placeholder="搜索名称或类型" value={query} onChange={e=>search(e.target.value)}/>
        <div className="resource-grid">{items.map(([type,name,title,background])=>{
          const active = saved.includes(name);
          return <button key={name} aria-pressed={active} aria-label={(active?"取消收藏":"收藏")+name} onClick={()=>{
            const next = active ? saved.filter(n=>n!==name) : [...saved,name];
            localStorage.setItem("ave.saved",next.join(",")); save(next);
          }}>
            <strong style={{background}}>{title}</strong>
            <span>{name}<small>{type}</small><Bookmark fill={active?"currentColor":"none"}/></span>
          </button>;
        })}</div>
        {!items.length && (query ? <p>没有匹配的素材</p> : <button className="outline" onClick={browse}>去热门素材收藏</button>)}
      </>}
    </div>
  </section>;
}
