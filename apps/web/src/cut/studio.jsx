import {ThinRange} from "./thin-range.jsx";
import {useEffect,useRef,useState} from "react";
import {Plus,Magnet,Lock,LockOpen,Flag,Diamond,GripVertical,Trash2} from "lucide-react";
import {IconButton} from "../ui.js";
import {media,pack,clamp,slicePart,tween} from "./sequence.js";
import {analyze,recognize,saveSrt} from "./analysis.js";
import "./studio.css";

function repacked(base,parts){
  const duration=parts.at(-1)[1];
  const transitions=base.transitions.flatMap(t=>{
    const i=base.parts.findIndex(([a])=>a===t.at);
    if(i<1||i>=parts.length)return [];
    const [at,end]=parts[i],limit=Math.min(at-parts[i-1][0],end-at,3);
    return [{...t,at,before:at,limit,seconds:Math.min(limit,t.seconds)}];
  });
  return {parts,duration,transitions};
}

function rangeText(key,value){
  switch(key){
    case "volume": return Math.round(value*100)+"%";
    case "fadeIn": case "fadeOut": return value.toFixed(2)+" s";
    case "rotate": case "hue": return Math.round(value)+"°";
    case "p1": case "p2": return value.toFixed(2);
    default: return Math.round(value)+"%";
  }
}

export function Studio({base,session,time,seek,select,stamp,snap,setSnap,track,setTrack,selection}){
  const [tab,open]=useState("");
  useEffect(()=>{
    session.chooseLayer=(id,kind)=>{setTrack(id);open(id?(kind==="audio"?"声音":"叠加"):"片段")};
    return ()=>{delete session.chooseLayer};
  },[session]);
  useEffect(()=>{
    session.set({overlay:tab==="叠加"});
    return ()=>session.set({overlay:false});
  },[tab,session]);
  const [warning,report]=useState("");
  const [busy,setBusy]=useState(false);
  const picker=useRef(),destination=useRef();
  const {parts,layers,markers,locked,duration,fps}=base;
  const idx=parts.findIndex(([a,b])=>a<=time&&time<b);
  const index=idx<0?parts.length-1:idx;
  const overlay=layers.find(p=>p[2].id===track);
  const part=overlay??parts[index];
  const [a,b,m]=part;
  const save=(data,label,gesture)=>session.save(data,label,gesture);
  function change(data,label="调整片段",gesture){
    if(m.keys?.length && ["x","y","rotate","scale","opacity"].some(k=>k in data)){
      const t=clamp(time-a,0,b-a);
      const at={...tween(m,t),...data};
      const key={t,x:at.x??0,y:at.y??0,rotate:at.rotate??0,scale:at.scale??100,opacity:at.opacity??100};
      data.keys=[...m.keys.filter(k=>Math.abs(k.t-t)>.5/fps),key].sort((x,y)=>x.t-y.t);
    }
    const next=[a,b,{...m,...data}];
    save(overlay?{layers:layers.map(p=>p===part?next:p)}:{parts:parts.map(p=>p===part?next:p)},label,gesture);
  }
  function replace(next,label){
    const packed=pack(next);
    save(repacked(base,packed),label);
    select(null);
  }
  function choose(kind){
    destination.current=kind;
    picker.current.accept=kind==="声音"?"audio/*":"video/*,image/*";
    picker.current.click();
  }
  async function run(fn){
    if(busy)return;
    report("");setBusy(true);
    try{await fn();}catch(e){report(e.message);}finally{setBusy(false);}
  }
  function check(){if(session.current()!==base)throw Error("时间线已改变，请重试");}
  async function add(files){
    const kind=destination.current;
    const list=await Promise.all(files.map(media));
    check();
    if(kind==="主轨"){
      const next=[...parts];let at=duration;
      for(const item of list)next.push([at,at+=item.length,item]);
      save({parts:next,duration:at},"追加素材");
      setTrack("");select(null);requestAnimationFrame(()=>seek(duration+.001));
    }else{
      const from=time>=duration-.01?0:time;
      const items=list.map(item=>[from,Math.min(duration,from+item.length),
        {...item,id:crypto.randomUUID(),scale:35,x:25,y:-25}]);
      save({layers:[...layers,...items]},"添加"+kind);
      setTrack(items[0][2].id);open(kind==="声音"?"声音":"画面");
    }
  }
  function range(key,label,min,max,initial=0,step=1){
    const value=tween(m,time-a)[key]??initial;
    return <ThinRange {...{label,min,max,step,value}} valueText={rangeText(key,value)}
      set={(value,gesture)=>change({[key]:value},label,gesture)}/>;
  }
  const toggle=(key,label)=><button aria-pressed={!!m[key]} onClick={()=>change({[key]:!m[key]},label)}>{label}</button>;
  function marker(){
    const existing=markers.find(t=>Math.abs(t-time)<.5/fps);
    save({markers:existing==null?[...markers,time]:markers.filter(t=>t!==existing)},"时间标记");
  }
  useEffect(()=>{
    function key(e){
      if(e.metaKey||e.ctrlKey||e.altKey||e.target.closest("textarea,input,select")||document.querySelector("dialog[open]"))return;
      if(e.key.toLowerCase()==="m")marker();
      if(e.key.toLowerCase()==="s")setSnap(!snap);
      if(e.key==="ArrowRight"||e.key==="ArrowLeft"){
        e.preventDefault();e.stopPropagation();seek(time+(e.key==="ArrowRight"?1:-1)/fps);
      }
    }
    window.addEventListener("keydown",key,true);
    return ()=>window.removeEventListener("keydown",key,true);
  });
  async function motion(follow) {
    const result=await analyze(part,follow);
    check();change(result,follow?"中心跟踪":"画面防抖");
  }
  function keyframe(){
    const t=time-a;
    const key={t,x:m.x??0,y:m.y??0,rotate:m.rotate??0,scale:m.scale??100,opacity:m.opacity??100};
    change({keys:[...(m.keys??[]).filter(k=>Math.abs(k.t-t)>.5/fps),key].sort((p,q)=>p.t-q.t)},"设置关键帧");
  }
  return <>
    <div className="studio-bar">
      <input hidden multiple ref={picker} type="file" onChange={e=>{
        const files=Array.from(e.target.files);e.target.value="";if(files.length)run(()=>add(files));
      }}/>
      <IconButton icon={Plus} label="追加素材" disabled={locked||busy} onClick={()=>choose("主轨")}/>
      {["片段","画面","调色","声音","叠加","字幕轨"].map(t=>
        <button key={t} aria-pressed={tab===t} onClick={()=>{open(tab===t?"":t);report("");}}>{t}</button>)}
      <span className="grow"/>
      <IconButton icon={Magnet} label="磁吸" aria-pressed={snap} onClick={()=>setSnap(!snap)}/>
      <IconButton icon={Flag} label="标记" onClick={marker}/>
      <IconButton icon={locked?Lock:LockOpen} label={locked?"解锁主轨":"锁定主轨"} aria-pressed={locked} onClick={()=>save({locked:!locked},"主轨锁定")}/>
    </div>
    {(busy||warning) && <button className="studio-status" onClick={()=>report("")}>{busy?"处理中…":warning}</button>}
    {tab && <fieldset className="studio-pane" disabled={busy || (locked&&!overlay&&tab!=="叠加"&&tab!=="字幕轨")}>
      <div className="studio-target">
        <button aria-pressed={!overlay} onClick={()=>setTrack("")}>V1 · {index+1}</button>
        {layers.map(([, ,layer],i)=><button key={layer.id} aria-pressed={layer===m} onClick={()=>{setTrack(layer.id);seek(layers[i][0]);}}>
          {layer.kind==="audio"?"音频":"叠加"} {i+1}</button>)}
        <span className="truncate">{m.name}</span>
        {overlay && <IconButton label="删除轨道" icon={Trash2} onClick={()=>{save({layers:layers.filter(p=>p!==overlay)},"删除轨道");setTrack("");}}/>}
      </div>
      {tab==="片段" && <>
        <button onClick={()=>seek(time-1/fps)}>上一帧</button><button onClick={()=>seek(time+1/fps)}>下一帧</button>
        <select aria-label="序列帧率" value={fps} onChange={e=>save({fps:+e.target.value},"帧率")}>
          {[24,25,30,50,60].map(n=><option key={n} value={n}>{n} fps</option>)}
        </select>
        {!overlay && <>
          <select aria-label="片段变速" value={m.rate??1} onChange={e=>{
            const rate=+e.target.value;
            replace(parts.map(p=>p===part?[a,a+(b-a)*(m.rate??1)/rate,{...m,rate}]:p),"片段变速");
            seek(a);
          }}>{[.25,.5,.75,1,1.25,1.5,2,3,4].map(n=><option key={n} value={n}>变速 {n}×</option>)}</select>
          <select aria-label="速度曲线" value={m.curve??"线性"} onChange={e=>change({curve:e.target.value},"速度曲线")}>
            {["线性","加速","减速","缓入缓出","贝塞尔"].map(v=><option key={v}>{v}</option>)}
          </select>
          {m.curve==="贝塞尔" && <div className="range-pair">{range("p1","控制点 1",0,1,.1,.01)}{range("p2","控制点 2",0,1,.9,.01)}</div>}
        </>}
        {toggle("reverse","倒放")}{toggle("freeze","定格")}
        <div className="range-pair">{range("fadeIn","淡入",0,Math.min(3,(b-a)/2),0,.05)}{range("fadeOut","淡出",0,Math.min(3,(b-a)/2),0,.05)}</div>
      </>}
      {tab==="画面" && <>
        <select aria-label="裁剪比例" value={m.crop??0} onChange={e=>change({crop:+e.target.value},"裁剪")}>
          {[[0,"原比例"],[1,"1:1"],[16/9,"16:9"],[9/16,"9:16"],[4/3,"4:3"]].map(([v,n])=><option key={v} value={v}>{n}</option>)}
        </select>
        <button onClick={()=>change({rotate:((m.rotate||0)+90)%360},"旋转")}>旋转 90°</button>
        <select aria-label="蒙版" value={m.mask??"无蒙版"} onChange={e=>change({mask:e.target.value},"蒙版")}>
          {["无蒙版","圆形","椭圆"].map(n=><option key={n}>{n}</option>)}
        </select>
        {range("scale","缩放",5,300,100)}
        <div className="range-pair">{range("x","水平",-100,100)}{range("y","垂直",-100,100)}</div>
        <div className="range-pair">{range("rotate","角度",-180,360)}{range("opacity","透明度",0,100,100)}</div>
        <button disabled={time<a||time>b} onClick={keyframe}><Diamond/>关键帧</button>
        {m.keys?.map(k=><button key={k.t} onClick={()=>seek(a+k.t)}>{stamp(a+k.t)}</button>)}
        {!!m.keys?.length && <button onClick={()=>change({keys:[]})}>清除关键帧</button>}
        {m.kind==="video" && <><button onClick={()=>run(()=>motion(true))}>中心跟踪</button>
        <button onClick={()=>run(()=>motion(false))}>防抖</button>
        {m.motion && <button onClick={()=>change({motion:null})}>清除运动</button>}</>}
      </>}
      {tab==="调色" && <>
        <div className="range-pair">{range("light","亮度",0,200,100)}{range("contrast","对比度",0,200,100)}</div>
        <div className="range-pair">{range("saturation","饱和度",0,250,100)}{range("hue","色相",-180,180)}</div>
        <button onClick={()=>change({light:100,contrast:100,saturation:100,hue:0},"还原颜色")}>重置</button>
      </>}
      {tab==="声音" && <>
        {range("volume","音量",0,2,1,.01)}{toggle("mute","静音")}
        <button onClick={()=>choose("声音")}>添加音频</button>
        {m.kind==="video" && <button disabled={!!overlay||!!m.detached} onClick={()=>{
          const id=crypto.randomUUID();
          save({parts:parts.map(p=>p===part?[a,b,{...m,mute:true,detached:true}]:p),
            layers:[...layers,[a,b,{...m,id,kind:"audio"}]]},"音画分离");setTrack(id);
        }}>音画分离</button>}
        <Wave url={m.url}/>
      </>}
      {tab==="叠加" && <>
        <small>点击上方素材添加叠加，或从本机选择</small><button onClick={()=>choose("画中画")}><Plus/>图片或视频</button>
        <button onClick={()=>choose("声音")}><Plus/>音频</button>
        {overlay && <>
          <div className="range-pair">{range("scale","尺寸",5,180,35)}{range("opacity","透明度",0,100,100)}</div>
          <button onClick={()=>save({layers:[...layers.filter(x=>x!==overlay),overlay]},"置于顶层")}>置于顶层</button>
        </>}
      </>}
      {tab==="字幕轨" && <>
        <button disabled={m.kind==="image"} onClick={()=>run(async()=>{
          const added=await recognize(part);check();
          if(added.some(c=>base.captions.some(s=>s.start<c.end&&s.end>c.start)))throw Error("识别区间已有字幕");
          save({captions:[...base.captions,...added].sort((x,y)=>x.start-y.start)},"本机语音识别");
        })}>本机识别字幕</button>
        <button disabled={!base.captions.length} onClick={()=>saveSrt(base.captions)}>导出 SRT</button>
      </>}
    </fieldset>}
  </>;
}

export function Wave({url}){
  const [samples,set]=useState(null);
  useEffect(()=>{
    let live=true;
    set(null);
    fetch(url).then(r=>r.arrayBuffer()).then(b=>new OfflineAudioContext(1,1,16000).decodeAudioData(b))
      .then(buffer=>{
        const data=buffer.getChannelData(0),step=Math.ceil(data.length/160);
        if(live)set(Array.from({length:160},(_,i)=>{
          let peak=0;for(let j=i*step;j<Math.min((i+1)*step,data.length);j++)peak=Math.max(peak,Math.abs(data[j]));
          return peak;
        }));
      }).catch(()=>{if(live)set([]);});
    return ()=>{live=false;};
  },[url]);
  if(!samples?.length)return <small>{samples?"没有可解码音轨":"读取音轨…"}</small>;
  return <svg viewBox="0 0 320 42" className="audio-wave">{samples.map((v,i)=><path key={i} stroke="currentColor" d={"M"+i*2+" "+(21-20*v)+"v"+(40*v)}/>)}</svg>;
}

export function Lane({part,index,layer,session,base,seek,select,snap,track,setTrack,children}){
  const [a,b,m]=part,duration=base.duration;
  const ref=useRef();
  const [ghost,show]=useState(null);
  const [x,y]=ghost??part;
  function down(e){
    if(e.button||!e.isPrimary||(!layer&&base.locked))return;
    e.stopPropagation();
    const r=e.currentTarget.parentElement.getBoundingClientRect();
    ref.current={start:e.clientX,width:r.width,edge:e.target.closest("[data-handle]")?.dataset.handle};
    e.currentTarget.setPointerCapture(e.pointerId);
    if(layer)setTrack(m.id);else setTrack("");
    select(null);seek(a);
  }
  function move(e){
    const g=ref.current;if(!g)return;
    const delta=(e.clientX-g.start)*duration/g.width;
    const nearest=t=>{
      if(!snap)return t;
      const magnet=[0,duration,...base.markers,...base.parts.flatMap(([l,r])=>[l,r])].find(v=>Math.abs(v-t)<duration*6/g.width);
      return magnet??Math.round(t*base.fps)/base.fps;
    };
    const min=Math.min(.05,b-a);
    let left=a,right=b;
    if(g.edge==="left")left=clamp(nearest(a+delta),a,b-min);
    else if(g.edge==="right")right=clamp(nearest(b+delta),a+min,b);
    else {
      left=clamp(nearest(a+delta),0,duration-(b-a));right=left+b-a;
      g.to=base.parts.findIndex(([,end])=>end>clamp((a+b)/2+delta,0,duration-.001));
    }
    show(g.next=[left,right]);seek(g.edge==="right"?right:left);
  }
  function up(){
    const g=ref.current;ref.current=null;show(null);
    if(!g?.next)return;
    const [l,r]=g.next;
    const next=g.edge?slicePart(part,l,r):[l,r,m];
    if(layer)session.save({layers:base.layers.map(p=>p===part?next:p)},"调整叠加轨");
    else if(g.edge || (g.to>=0&&g.to!==index)){
      const list=[...base.parts];
      if(g.edge) list[index]=next;
      else {list.splice(index,1);list.splice(g.to,0,part);}
      const packed=pack(list);
      session.save(repacked(base,packed),g.edge?"修剪片段":"重排片段");
      seek(packed[g.edge?index:g.to][0]);
    }
  }
  const handlers={onPointerDown:down,onPointerMove:move,onPointerUp:up,onPointerCancel:()=>{ref.current=null;show(null);}};
  return <div className={layer?"studio-layer":"studio-part"} data-picked={!!layer&&m.id===track} data-moving={!!ghost}
    style={{left:x/duration*100+"%",width:(y-x)/duration*100+"%"}} {...(layer?handlers:{})}>
    {children}
    {layer?<span className="truncate">{m.kind==="audio"?"♫":"▣"}　{m.name}</span>:
      <button disabled={base.locked} aria-label={"移动片段 "+(index+1)} {...handlers} onClick={e=>{if(!e.detail)seek(a);}}><GripVertical/>{index+1}</button>}
    {["left","right"].map((edge,i)=><button key={edge} disabled={!layer&&base.locked} data-handle={edge} aria-label={(i?"调整出点":"调整入点")+(index+1)} {...handlers}/>)}
  </div>;
}
